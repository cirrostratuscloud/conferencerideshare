# Initial data. The event ignores later changes (admin UI toggles it); seeded places are managed here.
locals {
  seed_event_id = "reinvent-2026"

  seed_places = {
    venetian           = { name = "The Venetian / Venetian Expo (re:Invent)", address = "3355 S Las Vegas Blvd", lat = 36.1215, lon = -115.1696, kind = "venue" }
    caesars-forum      = { name = "Caesars Forum", address = "3911 S Koval Ln", lat = 36.1155, lon = -115.163, kind = "venue" }
    wynn-encore        = { name = "Wynn / Encore", address = "3131 S Las Vegas Blvd", lat = 36.1267, lon = -115.166, kind = "venue" }
    mgm-grand          = { name = "MGM Grand", address = "3799 S Las Vegas Blvd", lat = 36.1024, lon = -115.1699, kind = "venue" }
    mandalay-bay       = { name = "Mandalay Bay", address = "3950 S Las Vegas Blvd", lat = 36.0909, lon = -115.1767, kind = "venue" }
    aria               = { name = "ARIA", address = "3730 S Las Vegas Blvd", lat = 36.1073, lon = -115.1765, kind = "hotel" }
    cosmopolitan       = { name = "The Cosmopolitan", address = "3708 S Las Vegas Blvd", lat = 36.1099, lon = -115.174, kind = "hotel" }
    bellagio           = { name = "Bellagio", address = "3600 S Las Vegas Blvd", lat = 36.1129, lon = -115.1767, kind = "hotel" }
    paris              = { name = "Paris Las Vegas", address = "3655 S Las Vegas Blvd", lat = 36.1125, lon = -115.1707, kind = "hotel" }
    linq               = { name = "The LINQ", address = "3535 S Las Vegas Blvd", lat = 36.1178, lon = -115.1708, kind = "hotel" }
    flamingo           = { name = "Flamingo", address = "3555 S Las Vegas Blvd", lat = 36.1162, lon = -115.1709, kind = "hotel" }
    park-mgm           = { name = "Park MGM", address = "3770 S Las Vegas Blvd", lat = 36.1027, lon = -115.1722, kind = "hotel" }
    new-york-new-york  = { name = "New York-New York", address = "3790 S Las Vegas Blvd", lat = 36.1023, lon = -115.1745, kind = "hotel" }
    luxor              = { name = "Luxor", address = "3900 S Las Vegas Blvd", lat = 36.0955, lon = -115.1761, kind = "hotel" }
    treasure-island    = { name = "Treasure Island", address = "3300 S Las Vegas Blvd", lat = 36.1247, lon = -115.1722, kind = "hotel" }
    resorts-world      = { name = "Resorts World", address = "3000 S Las Vegas Blvd", lat = 36.136, lon = -115.1658, kind = "hotel" }
    harry-reid-airport = { name = "Harry Reid Airport (LAS)", address = "5757 Wayne Newton Blvd", lat = 36.084, lon = -115.1537, kind = "airport" }
  }
}

resource "aws_dynamodb_table_item" "seed_event" {
  table_name = aws_dynamodb_table.main.name
  hash_key   = "pk"
  range_key  = "sk"

  item = jsonencode({
    pk        = { S = "EVENTS" }
    sk        = { S = "EVENT#${local.seed_event_id}" }
    id        = { S = local.seed_event_id }
    name      = { S = "AWS re:Invent 2026" }
    city      = { S = "Las Vegas" }
    timezone  = { S = "America/Los_Angeles" }
    startDate = { S = "2026-11-30" }
    endDate   = { S = "2026-12-04" }
    active    = { BOOL = true }
  })

  lifecycle {
    ignore_changes = [item]
  }
}

resource "aws_dynamodb_table_item" "seed_place" {
  for_each = local.seed_places

  table_name = aws_dynamodb_table.main.name
  hash_key   = "pk"
  range_key  = "sk"

  item = jsonencode({
    pk      = { S = "EVENT#${local.seed_event_id}" }
    sk      = { S = "PLACE#${each.key}" }
    id      = { S = each.key }
    name    = { S = each.value.name }
    address = { S = each.value.address }
    kind    = { S = each.value.kind }
    lat     = { N = tostring(each.value.lat) }
    lon     = { N = tostring(each.value.lon) }
  })
}
