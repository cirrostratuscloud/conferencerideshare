# Single table:
#   pk=EVENTS          sk=EVENT#<id>              events
#   pk=EVENT#<id>      sk=PLACE#<id>              common hotels/venues
#   pk=EVENT#<id>      sk=RIDE#<uuid>             ride offers and requests (ttl)
#   pk=EVENT#<id>      sk=JOIN#<rideId>#<userId>  seat claims (ttl)
resource "aws_dynamodb_table" "main" {
  name         = "conferencerideshare"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "pk"
  range_key    = "sk"

  attribute {
    name = "pk"
    type = "S"
  }

  attribute {
    name = "sk"
    type = "S"
  }

  ttl {
    attribute_name = "ttl"
    enabled        = true
  }

  point_in_time_recovery {
    enabled = true
  }
}
