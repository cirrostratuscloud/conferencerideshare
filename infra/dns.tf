resource "aws_route53_zone" "main" {
  name    = var.domain_name
  comment = "Conference rideshare MVP"
}
