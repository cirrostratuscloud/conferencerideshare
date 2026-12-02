output "zone_id" {
  value = aws_route53_zone.main.zone_id
}

output "name_servers" {
  description = "Create an NS record for rideshare in the cirrostratus.cloud zone with these values"
  value       = aws_route53_zone.main.name_servers
}

output "site_url" {
  value = "https://${var.domain_name}/"
}

output "user_pool_id" {
  value = aws_cognito_user_pool.main.id
}

output "api_endpoint" {
  value = aws_apigatewayv2_api.api.api_endpoint
}
