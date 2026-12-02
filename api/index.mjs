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
import { SESv2Client, SendEmailCommand } from "@aws-sdk/client-sesv2";
import {
  CognitoIdentityProviderClient,
  ListUsersCommand,
  ListUsersInGroupCommand,
  AdminAddUserToGroupCommand,
  AdminRemoveUserFromGroupCommand,
  AdminDisableUserCommand,
  AdminEnableUserCommand,
  AdminUserGlobalSignOutCommand,
} from "@aws-sdk/client-cognito-identity-provider";
import { randomUUID } from "node:crypto";

const TABLE = process.env.TABLE_NAME;
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});

const ses = new SESv2Client({});
const cognito = new CognitoIdentityProviderClient({});
const USER_POOL_ID = process.env.USER_POOL_ID;
const FROM_EMAIL = process.env.FROM_EMAIL;
const SITE_URL = process.env.SITE_URL;

// "Now" and "leaving soon" posts expire 1 hour after posting; scheduled rides 1 hour
// after their departure time. Expired rides are hidden at once; DynamoDB TTL deletes
// them later (TTL deletion can lag, so it is not what hides them).
const EXPIRE_MS = 60 * 60 * 1000;
const expiresAt = (r) => Date.parse(r.expiresAt ?? r.departAt) + (r.expiresAt ? 0 : EXPIRE_MS);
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

function timezone(v) {
  const tz = str(v, "timezone", { max: 40 });
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
  } catch {
    throw bad("unknown timezone (use e.g. America/Los_Angeles)");
  }
  return tz;
}

// Offset of `tz` from UTC at instant `ms`, in milliseconds.
function tzOffset(ms, tz) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
    }).formatToParts(new Date(ms)).map((x) => [x.type, x.value]),
  );
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
}

// "2026-12-03T08:00" as wall-clock time in `tz` -> epoch ms.
function zonedToUtc(local, tz) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(String(local ?? ""));
  if (!m) throw bad("invalid departure time");
  const wall = Date.UTC(m[1], m[2] - 1, m[3], m[4], m[5]);
  let t = wall - tzOffset(wall, tz);
  t = wall - tzOffset(t, tz); // second pass settles DST transitions
  return t;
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
  return {
    label: str(p.label, `${name} address`, { max: 150 }),
    address: str(p.address, `${name} address`, { max: 150, required: false }),
    ...coord(p.lat, p.lon),
  };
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
  const nowMs = Date.now();
  const joinsByRide = new Map();
  for (const j of joins) {
    if (!joinsByRide.has(j.rideId)) joinsByRide.set(j.rideId, []);
    joinsByRide.get(j.rideId).push(j);
  }

  const out = [];
  for (const r of rides) {
    if (expiresAt(r) <= nowMs) continue;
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
      createdAt: r.createdAt,
      expiresAt: new Date(expiresAt(r)).toISOString(),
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
    // Wall-clock time is interpreted in the event's timezone, not the browser's.
    depart = body.departLocal ? zonedToUtc(body.departLocal, ev.timezone) : Date.parse(body.departAt);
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
    timezone: ev.timezone,
    contact: str(body.contact, "how to find you", { max: 80 }),
    notes: str(body.notes, "notes", { max: 300, required: false }),
    userId: user.id,
    userName: user.name,
    userEmail: user.email,
    createdAt: new Date(now).toISOString(),
  };
  const expires = (body.mode === "scheduled" ? depart : now) + EXPIRE_MS;
  Object.assign(item, {
    expiresAt: new Date(expires).toISOString(),
    ttl: Math.floor(expires / 1000),
  });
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
  await Promise.all(
    joins.map((j) =>
      sendEmail(
        j.userEmail,
        "A ride you joined was cancelled",
        `${oneLine(ride.userName)} cancelled the ride ${rideSummary(ride)}.\n\n` +
          `Find another ride: ${SITE_URL}#find\n`,
      ),
    ),
  );
  return json(200, { ok: true });
}

async function joinRide({ user, params, body }) {
  const [eventId, rideId] = params;
  const ride = await getRide(eventId, rideId);
  const contact = str(body.contact, "how to find you", { max: 80 });
  if (ride.type !== "offer") throw bad("only offers can be joined");
  if (expiresAt(ride) <= Date.now()) throw bad("this ride has expired");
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
                userEmail: user.email,
                contact,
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
  const left = ride.seatsLeft - 1;
  await sendEmail(
    ride.userEmail,
    `${user.name} joined your ride`,
    `${oneLine(user.name)} joined your ride ${rideSummary(ride)}.\n\n` +
      `How to find them: ${oneLine(contact)}\n` +
      `Seats left: ${left} of ${ride.seats}\n\n` +
      `${SITE_URL}#mine\n`,
  );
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

// ---------- public (no sign-in) ----------
// Teaser for signed-out visitors: active events, common places and open rides with
// their real pickup/drop-off locations (so people recognise their own hotel).
// No names, contacts or notes.
async function publicOverview() {
  const events = (await queryAll("EVENTS", "EVENT#")).filter((e) => e.active);
  const nowMs = Date.now();
  const out = [];
  for (const e of events) {
    const [places, rides] = await Promise.all([
      queryAll(`EVENT#${e.id}`, "PLACE#"),
      queryAll(`EVENT#${e.id}`, "RIDE#"),
    ]);
    const anon = (p) => ({ placeId: p.placeId, label: p.label, lat: p.lat, lon: p.lon });
    const open = rides
      .filter((r) => expiresAt(r) > nowMs && (r.type !== "offer" || r.seatsLeft > 0))
      .map((r) => ({
        id: r.id,
        type: r.type,
        mode: r.mode,
        departAt: r.departAt,
        createdAt: r.createdAt,
        expiresAt: new Date(expiresAt(r)).toISOString(),
        origin: anon(r.origin),
        destination: anon(r.destination),
        seats: r.seats,
        seatsLeft: r.seatsLeft,
        party: r.party,
      }))
      .sort((a, b) => a.departAt.localeCompare(b.departAt));
    out.push({
      event: publicEvent(e),
      places: places
        .map((p) => ({ id: p.id, name: p.name, address: p.address, kind: p.kind, lat: p.lat, lon: p.lon }))
        .sort((a, b) => a.name.localeCompare(b.name)),
      rides: open,
    });
  }
  return {
    statusCode: 200,
    headers: { "content-type": "application/json", "cache-control": "public, max-age=30" },
    body: JSON.stringify(out),
  };
}

// ---------- email notifications ----------
// Plain text only, so user-provided text cannot inject markup. Failures are logged and
// never fail the request: the join/cancel itself already succeeded.
const oneLine = (v) => String(v ?? "").replace(/[\r\n]+/g, " ").slice(0, 150);

function rideSummary(ride) {
  const when = new Date(ride.departAt).toLocaleString("en-US", {
    timeZone: ride.timezone || "America/Los_Angeles",
    weekday: "short",
    hour: "numeric",
    minute: "2-digit",
  });
  return `${oneLine(ride.origin.label)} -> ${oneLine(ride.destination.label)}, ${when}`;
}

async function sendEmail(to, subject, text) {
  if (!to || !FROM_EMAIL) return;
  try {
    await ses.send(
      new SendEmailCommand({
        FromEmailAddress: FROM_EMAIL,
        Destination: { ToAddresses: [to] },
        Content: {
          Simple: {
            Subject: { Data: oneLine(subject) },
            Body: { Text: { Data: text } },
          },
        },
      }),
    );
  } catch (e) {
    console.error("email failed", e.name, e.message);
  }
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
    timezone: timezone(body.timezone ?? "America/Los_Angeles"),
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
  if (body.timezone) {
    sets.push("#tz = :tz");
    names["#tz"] = "timezone";
    vals[":tz"] = timezone(body.timezone);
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

// ---------- admin: users ----------

async function cognitoAll(Command, input, key) {
  const out = [];
  let NextToken;
  do {
    const r = await cognito.send(new Command({ UserPoolId: USER_POOL_ID, ...input, NextToken }));
    out.push(...(r[key] ?? []));
    NextToken = r.NextToken;
  } while (NextToken);
  return out;
}

async function cognitoAllPaged(input) {
  // ListUsers uses PaginationToken instead of NextToken.
  const out = [];
  let PaginationToken;
  do {
    const r = await cognito.send(new ListUsersCommand({ UserPoolId: USER_POOL_ID, ...input, PaginationToken }));
    out.push(...(r.Users ?? []));
    PaginationToken = r.PaginationToken;
  } while (PaginationToken);
  return out;
}

async function adminListUsers({ query }) {
  const [users, admins] = await Promise.all([
    cognitoAllPaged({}),
    cognitoAll(ListUsersInGroupCommand, { GroupName: "admin" }, "Users"),
  ]);
  const adminSet = new Set(admins.map((u) => u.Username));

  // Activity in the selected event: active posts and joined rides per user.
  const posts = new Map();
  const joined = new Map();
  if (query.event && SLUG.test(query.event)) {
    const nowMs = Date.now();
    const [rides, joins] = await Promise.all([
      queryAll(`EVENT#${query.event}`, "RIDE#"),
      queryAll(`EVENT#${query.event}`, "JOIN#"),
    ]);
    for (const r of rides) if (expiresAt(r) > nowMs) posts.set(r.userId, (posts.get(r.userId) ?? 0) + 1);
    for (const j of joins) joined.set(j.userId, (joined.get(j.userId) ?? 0) + 1);
  }

  const attr = (u, n) => (u.Attributes ?? []).find((a) => a.Name === n)?.Value;
  const out = users.map((u) => {
    const sub = attr(u, "sub") ?? u.Username;
    return {
      id: u.Username,
      email: attr(u, "email"),
      emailVerified: attr(u, "email_verified") === "true",
      status: u.UserStatus,
      enabled: u.Enabled,
      createdAt: u.UserCreateDate,
      lastModified: u.UserLastModifiedDate,
      admin: adminSet.has(u.Username),
      activePosts: posts.get(sub) ?? 0,
      joinedRides: joined.get(sub) ?? 0,
    };
  });
  out.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  return json(200, out);
}

async function adminUserAction({ user, params }, action) {
  const target = params[0];
  if (target === user.id) throw bad("You cannot change your own account here");
  const base = { UserPoolId: USER_POOL_ID, Username: target };
  try {
    if (action === "grant") await cognito.send(new AdminAddUserToGroupCommand({ ...base, GroupName: "admin" }));
    if (action === "revoke") await cognito.send(new AdminRemoveUserFromGroupCommand({ ...base, GroupName: "admin" }));
    if (action === "disable") {
      await cognito.send(new AdminDisableUserCommand(base));
      // Revoke refresh tokens so the user is out within the 1h ID token lifetime.
      await cognito.send(new AdminUserGlobalSignOutCommand(base)).catch(() => {});
    }
    if (action === "enable") await cognito.send(new AdminEnableUserCommand(base));
  } catch (e) {
    if (e.name === "UserNotFoundException") throw new HttpError(404, "user not found");
    throw e;
  }
  return json(200, { ok: true });
}

// ---------- router ----------

const E = "([a-z0-9-]+)";
const ID = "([A-Za-z0-9-]+)";
const publicRoutes = [["GET", "^/api/public/overview$", publicOverview]].map(([method, re, fn]) => ({
  method,
  re: new RegExp(re),
  fn,
}));

const routes = [
  ["GET", `^/api/events$`, listEvents],
  ["GET", `^/api/events/${E}/places$`, listPlaces],
  ["GET", `^/api/events/${E}/rides$`, listRides],
  ["POST", `^/api/events/${E}/rides$`, createRide],
  ["DELETE", `^/api/events/${E}/rides/${ID}$`, deleteRide],
  ["POST", `^/api/events/${E}/rides/${ID}/join$`, joinRide],
  ["DELETE", `^/api/events/${E}/rides/${ID}/join$`, leaveRide],
  ["GET", `^/api/admin/me$`, async () => json(200, { admin: true }), true],
  ["POST", `^/api/admin/events$`, adminCreateEvent, true],
  ["PUT", `^/api/admin/events/${E}$`, adminUpdateEvent, true],
  ["POST", `^/api/admin/events/${E}/places$`, adminAddPlace, true],
  ["DELETE", `^/api/admin/events/${E}/places/${ID}$`, adminDeletePlace, true],
  ["GET", `^/api/admin/users$`, adminListUsers, true],
  ["POST", `^/api/admin/users/${ID}/admin$`, (c) => adminUserAction(c, "grant"), true],
  ["DELETE", `^/api/admin/users/${ID}/admin$`, (c) => adminUserAction(c, "revoke"), true],
  ["POST", `^/api/admin/users/${ID}/disable$`, (c) => adminUserAction(c, "disable"), true],
  ["POST", `^/api/admin/users/${ID}/enable$`, (c) => adminUserAction(c, "enable"), true],
].map(([method, re, fn, admin]) => ({ method, re: new RegExp(re), fn, admin: !!admin }));

// HTTP API JWT authorizers pass list claims as a string like "[admin other]".
function groupsOf(claims) {
  const g = claims["cognito:groups"];
  if (Array.isArray(g)) return g;
  return String(g ?? "").replace(/^\[|\]$/g, "").split(/[\s,]+/).filter(Boolean);
}

export const handler = async (event) => {
  try {
    const method = event.requestContext.http.method;
    const path = event.rawPath;
    if (path.startsWith("/api/public/")) {
      const r = publicRoutes.find((x) => x.method === method && x.re.test(path));
      if (!r) throw new HttpError(404, "not found");
      return await r.fn();
    }

    const claims = event.requestContext.authorizer?.jwt?.claims;
    if (!claims?.sub) throw new HttpError(401, "sign in required");
    const email = String(claims.email ?? "");
    const user = {
      id: claims.sub,
      name: email.split("@")[0] || "someone",
      email: claims.email_verified === "true" || claims.email_verified === true ? email : undefined,
      admin: groupsOf(claims).includes("admin"),
    };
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
