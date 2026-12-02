import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
  TransactWriteCommand,
  BatchWriteCommand,
} from "@aws-sdk/lib-dynamodb";
import { randomUUID } from "node:crypto";

const TABLE = process.env.TABLE_NAME;
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});

const GRACE_MS = 15 * 60 * 1000; // rides stay visible this long after departure time
const MAX_AHEAD_MS = 14 * 24 * 3600 * 1000;
const SLUG = /^[a-z0-9][a-z0-9-]{0,39}$/;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const bad = (m) => new HttpError(400, m);

const json = (status, body) => ({
  statusCode: status,
  headers: { "content-type": "application/json", "cache-control": "no-store" },
  body: JSON.stringify(body),
});

function str(v, name, { max = 200, required = true } = {}) {
  if (v == null || v === "") {
    if (required) throw bad(`${name} is required`);
    return undefined;
  }
  if (typeof v !== "string") throw bad(`${name} must be text`);
  const t = v.trim();
  if (!t && required) throw bad(`${name} is required`);
  if (t.length > max) throw bad(`${name} is too long`);
  return t || undefined;
}

function int(v, name, min, max) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw bad(`${name} must be ${min}-${max}`);
  return n;
}

function coord(lat, lon) {
  if (lat == null && lon == null) return {};
  const la = Number(lat);
  const lo = Number(lon);
  if (!(la >= -90 && la <= 90 && lo >= -180 && lo <= 180)) throw bad("invalid coordinates");
  return { lat: la, lon: lo };
}

const slug = (s) =>
  s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);

// ---------- data helpers ----------

async function queryAll(pk, prefix) {
  const out = [];
  let key;
  do {
    const r = await ddb.send(
      new QueryCommand({
        TableName: TABLE,
        KeyConditionExpression: "pk = :pk AND begins_with(sk, :p)",
        ExpressionAttributeValues: { ":pk": pk, ":p": prefix },
        ExclusiveStartKey: key,
      }),
    );
    out.push(...(r.Items ?? []));
    key = r.LastEvaluatedKey;
  } while (key);
  return out;
}

async function getEvent(eventId) {
  if (!SLUG.test(eventId)) throw bad("bad event id");
  const r = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: { pk: "EVENTS", sk: `EVENT#${eventId}` } }),
  );
  if (!r.Item) throw new HttpError(404, "event not found");
  return r.Item;
}

const publicEvent = (e) => ({
  id: e.id,
  name: e.name,
  city: e.city,
  timezone: e.timezone,
  startDate: e.startDate,
  endDate: e.endDate,
  active: e.active,
});

async function resolvePlace(eventId, p, name) {
  if (!p || typeof p !== "object") throw bad(`${name} is required`);
  if (p.placeId) {
    const r = await ddb.send(
      new GetCommand({
        TableName: TABLE,
        Key: { pk: `EVENT#${eventId}`, sk: `PLACE#${String(p.placeId)}` },
      }),
    );
    if (!r.Item) throw bad(`${name}: unknown place`);
    return {
      placeId: r.Item.id,
      label: r.Item.name,
      address: r.Item.address,
      lat: r.Item.lat,
      lon: r.Item.lon,
    };
  }
  return { label: str(p.label, `${name} address`, { max: 150 }), ...coord(p.lat, p.lon) };
}

// ---------- public handlers ----------

async function listEvents({ user, query }) {
  const items = await queryAll("EVENTS", "EVENT#");
  const all = user.admin && query.all === "1";
  return json(200, items.filter((e) => all || e.active).map(publicEvent));
}

async function listPlaces({ params }) {
  await getEvent(params[0]);
  const items = await queryAll(`EVENT#${params[0]}`, "PLACE#");
  items.sort((a, b) => a.name.localeCompare(b.name));
  return json(
    200,
    items.map((p) => ({
      id: p.id,
      name: p.name,
      address: p.address,
      kind: p.kind,
      lat: p.lat,
      lon: p.lon,
    })),
  );
}

async function listRides({ user, params, query }) {
  const eventId = params[0];
  await getEvent(eventId);
  const [rides, joins] = await Promise.all([
    queryAll(`EVENT#${eventId}`, "RIDE#"),
    queryAll(`EVENT#${eventId}`, "JOIN#"),
  ]);
  const cutoff = Date.now() - GRACE_MS;
  const joinsByRide = new Map();
  for (const j of joins) {
    if (!joinsByRide.has(j.rideId)) joinsByRide.set(j.rideId, []);
    joinsByRide.get(j.rideId).push(j);
  }

  const out = [];
  for (const r of rides) {
    if (Date.parse(r.departAt) < cutoff) continue;
    if (query.type && r.type !== query.type) continue;
    if (query.origin && r.origin.placeId !== query.origin) continue;
    if (query.destination && r.destination.placeId !== query.destination) continue;

    const mine = r.userId === user.id;
    const rideJoins = joinsByRide.get(r.id) ?? [];
    const joined = rideJoins.some((j) => j.userId === user.id);
    const canSeeContact = r.type === "request" || mine || joined || user.admin;
    out.push({
      id: r.id,
      type: r.type,
      origin: r.origin,
      destination: r.destination,
      departAt: r.departAt,
      mode: r.mode,
      seats: r.seats,
      seatsLeft: r.seatsLeft,
      party: r.party,
      notes: r.notes,
      userName: r.userName,
      contact: canSeeContact ? r.contact : undefined,
      mine,
      joined,
      joins:
        mine || user.admin
          ? rideJoins.map((j) => ({ name: j.userName, contact: j.contact }))
          : undefined,
    });
  }
  out.sort((a, b) => a.departAt.localeCompare(b.departAt));
  return json(200, out);
}

async function createRide({ user, params, body }) {
  const eventId = params[0];
  const ev = await getEvent(eventId);
  if (!ev.active) throw bad("event is not active");

  const type = body.type;
  if (type !== "offer" && type !== "request") throw bad("type must be offer or request");

  const [origin, destination] = await Promise.all([
    resolvePlace(eventId, body.origin, "origin"),
    resolvePlace(eventId, body.destination, "destination"),
  ]);

  const now = Date.now();
  let depart;
  if (body.mode === "now") depart = now;
  else if (body.mode === "in10") depart = now + 10 * 60 * 1000;
  else if (body.mode === "scheduled") {
    depart = Date.parse(body.departAt);
    if (Number.isNaN(depart)) throw bad("invalid departure time");
    if (depart < now - 5 * 60 * 1000) throw bad("departure time is in the past");
    if (depart > now + MAX_AHEAD_MS) throw bad("departure time is too far ahead");
  } else throw bad("mode must be now, in10 or scheduled");

  const n = int(body.seats ?? 1, "seats", 1, 6);
  const item = {
    pk: `EVENT#${eventId}`,
    sk: "",
    id: randomUUID(),
    type,
    origin,
    destination,
    departAt: new Date(depart).toISOString(),
    mode: body.mode,
    contact: str(body.contact, "contact", { max: 80 }),
    notes: str(body.notes, "notes", { max: 300, required: false }),
    userId: user.id,
    userName: user.name,
    createdAt: new Date(now).toISOString(),
    ttl: Math.floor(depart / 1000) + 24 * 3600,
  };
  item.sk = `RIDE#${item.id}`;
  if (type === "offer") {
    item.seats = n;
    item.seatsLeft = n;
  } else item.party = n;

  await ddb.send(new PutCommand({ TableName: TABLE, Item: item }));
  return json(201, { id: item.id });
}

async function getRide(eventId, rideId) {
  const r = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: { pk: `EVENT#${eventId}`, sk: `RIDE#${rideId}` } }),
  );
  if (!r.Item) throw new HttpError(404, "ride not found");
  return r.Item;
}

async function deleteRide({ user, params }) {
  const [eventId, rideId] = params;
  const ride = await getRide(eventId, rideId);
  if (ride.userId !== user.id && !user.admin) throw new HttpError(403, "not your ride");
  const joins = await queryAll(`EVENT#${eventId}`, `JOIN#${rideId}#`);
  const keys = [{ pk: ride.pk, sk: ride.sk }, ...joins.map((j) => ({ pk: j.pk, sk: j.sk }))];
  await ddb.send(
    new BatchWriteCommand({
      RequestItems: { [TABLE]: keys.map((Key) => ({ DeleteRequest: { Key } })) },
    }),
  );
  return json(200, { ok: true });
}

async function joinRide({ user, params, body }) {
  const [eventId, rideId] = params;
  const ride = await getRide(eventId, rideId);
  if (ride.type !== "offer") throw bad("only offers can be joined");
  if (Date.parse(ride.departAt) < Date.now() - GRACE_MS) throw bad("ride already left");
  const pk = `EVENT#${eventId}`;
  try {
    await ddb.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Update: {
              TableName: TABLE,
              Key: { pk, sk: `RIDE#${rideId}` },
              UpdateExpression: "SET seatsLeft = seatsLeft - :one",
              ConditionExpression: "seatsLeft > :zero AND userId <> :me",
              ExpressionAttributeValues: { ":one": 1, ":zero": 0, ":me": user.id },
            },
          },
          {
            Put: {
              TableName: TABLE,
              Item: {
                pk,
                sk: `JOIN#${rideId}#${user.id}`,
                rideId,
                userId: user.id,
                userName: user.name,
                contact: str(body.contact, "contact", { max: 80 }),
                ttl: ride.ttl,
              },
              ConditionExpression: "attribute_not_exists(pk)",
            },
          },
        ],
      }),
    );
  } catch (e) {
    if (e.name === "TransactionCanceledException")
      throw new HttpError(409, "No seats left, already joined, or this is your own ride");
    throw e;
  }
  return json(200, { ok: true });
}

async function leaveRide({ user, params }) {
  const [eventId, rideId] = params;
  const pk = `EVENT#${eventId}`;
  try {
    await ddb.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Delete: {
              TableName: TABLE,
              Key: { pk, sk: `JOIN#${rideId}#${user.id}` },
              ConditionExpression: "attribute_exists(pk)",
            },
          },
          {
            Update: {
              TableName: TABLE,
              Key: { pk, sk: `RIDE#${rideId}` },
              UpdateExpression: "SET seatsLeft = seatsLeft + :one",
              ConditionExpression: "attribute_exists(pk)",
              ExpressionAttributeValues: { ":one": 1 },
            },
          },
        ],
      }),
    );
  } catch (e) {
    if (e.name === "TransactionCanceledException") throw new HttpError(409, "You have not joined this ride");
    throw e;
  }
  return json(200, { ok: true });
}

// ---------- admin handlers ----------

async function adminCreateEvent({ body }) {
  const name = str(body.name, "name", { max: 80 });
  const id = body.id ? str(body.id, "id", { max: 40 }) : slug(name);
  if (!SLUG.test(id)) throw bad("id must be lowercase letters, digits and dashes");
  const item = {
    pk: "EVENTS",
    sk: `EVENT#${id}`,
    id,
    name,
    city: str(body.city, "city", { max: 60 }),
    timezone: str(body.timezone ?? "America/Los_Angeles", "timezone", { max: 40 }),
    startDate: str(body.startDate, "startDate", { max: 10 }),
    endDate: str(body.endDate, "endDate", { max: 10 }),
    active: true,
  };
  try {
    await ddb.send(
      new PutCommand({
        TableName: TABLE,
        Item: item,
        ConditionExpression: "attribute_not_exists(pk)",
      }),
    );
  } catch (e) {
    if (e.name === "ConditionalCheckFailedException") throw new HttpError(409, "event id exists");
    throw e;
  }
  return json(201, publicEvent(item));
}

async function adminUpdateEvent({ params, body }) {
  const ev = await getEvent(params[0]);
  const sets = [];
  const vals = {};
  const names = {};
  if (typeof body.active === "boolean") {
    sets.push("#a = :a");
    names["#a"] = "active";
    vals[":a"] = body.active;
  }
  if (body.name) {
    sets.push("#n = :n");
    names["#n"] = "name";
    vals[":n"] = str(body.name, "name", { max: 80 });
  }
  if (!sets.length) throw bad("nothing to update");
  await ddb.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: { pk: ev.pk, sk: ev.sk },
      UpdateExpression: `SET ${sets.join(", ")}`,
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: vals,
    }),
  );
  return json(200, { ok: true });
}

async function adminAddPlace({ params, body }) {
  const eventId = params[0];
  await getEvent(eventId);
  const name = str(body.name, "name", { max: 80 });
  const id = slug(name);
  if (!id) throw bad("invalid name");
  const kind = ["hotel", "venue", "airport", "other"].includes(body.kind) ? body.kind : "other";
  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        pk: `EVENT#${eventId}`,
        sk: `PLACE#${id}`,
        id,
        name,
        address: str(body.address, "address", { max: 150 }),
        kind,
        ...coord(body.lat, body.lon),
      },
    }),
  );
  return json(201, { id });
}

async function adminDeletePlace({ params }) {
  const [eventId, placeId] = params;
  await ddb.send(
    new BatchWriteCommand({
      RequestItems: {
        [TABLE]: [{ DeleteRequest: { Key: { pk: `EVENT#${eventId}`, sk: `PLACE#${placeId}` } } }],
      },
    }),
  );
  return json(200, { ok: true });
}

// ---------- router ----------

const E = "([a-z0-9-]+)";
const ID = "([A-Za-z0-9-]+)";
const routes = [
  ["GET", `^/api/events$`, listEvents],
  ["GET", `^/api/events/${E}/places$`, listPlaces],
  ["GET", `^/api/events/${E}/rides$`, listRides],
  ["POST", `^/api/events/${E}/rides$`, createRide],
  ["DELETE", `^/api/events/${E}/rides/${ID}$`, deleteRide],
  ["POST", `^/api/events/${E}/rides/${ID}/join$`, joinRide],
  ["DELETE", `^/api/events/${E}/rides/${ID}/join$`, leaveRide],
  ["POST", `^/api/admin/events$`, adminCreateEvent, true],
  ["PUT", `^/api/admin/events/${E}$`, adminUpdateEvent, true],
  ["POST", `^/api/admin/events/${E}/places$`, adminAddPlace, true],
  ["DELETE", `^/api/admin/events/${E}/places/${ID}$`, adminDeletePlace, true],
].map(([method, re, fn, admin]) => ({ method, re: new RegExp(re), fn, admin: !!admin }));

export const handler = async (event) => {
  try {
    const claims = event.requestContext.authorizer.jwt.claims;
    const email = String(claims.email ?? "");
    const user = {
      id: claims.sub,
      name: email.split("@")[0] || "someone",
      admin: /\badmin\b/.test(String(claims["cognito:groups"] ?? "")),
    };
    const method = event.requestContext.http.method;
    const path = event.rawPath;

    for (const r of routes) {
      if (r.method !== method) continue;
      const m = r.re.exec(path);
      if (!m) continue;
      if (r.admin && !user.admin) throw new HttpError(403, "admin only");
      let body = {};
      if (event.body) {
        try {
          body = JSON.parse(event.body);
        } catch {
          throw bad("invalid JSON");
        }
      }
      return await r.fn({
        user,
        params: m.slice(1),
        query: event.queryStringParameters ?? {},
        body,
      });
    }
    throw new HttpError(404, "not found");
  } catch (e) {
    if (e instanceof HttpError) return json(e.status, { error: e.message });
    console.error(e);
    return json(500, { error: "internal error" });
  }
};
