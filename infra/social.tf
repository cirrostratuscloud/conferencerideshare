# Social sign-in. Each provider is created only when its credentials are set,
# e.g. in terraform.tfvars (gitignored). Redirect URI to register at each provider:
#   https://\<cognito domain>/oauth2/idpresponse   (see output social_redirect_uri)

locals {
  google_enabled = var.google_client_id != ""
  amazon_enabled = var.amazon_client_id != ""
  apple_enabled  = var.apple_services_id != ""

  social_providers = compact([
    local.google_enabled ? "Google" : "",
    local.apple_enabled ? "SignInWithApple" : "",
    local.amazon_enabled ? "LoginWithAmazon" : "",
  ])
}

resource "aws_cognito_identity_provider" "google" {
  count = local.google_enabled ? 1 : 0

  user_pool_id  = aws_cognito_user_pool.main.id
  provider_name = "Google"
  provider_type = "Google"

  provider_details = {
    client_id        = var.google_client_id
    client_secret    = var.google_client_secret
    authorize_scopes = "openid email profile"
  }

  attribute_mapping = {
    email          = "email"
    email_verified = "email_verified"
    username       = "sub"
  }

  # Cognito adds the URL fields itself; ignoring them avoids a diff on every plan.
  lifecycle {
    ignore_changes = [
      provider_details["attributes_url"],
      provider_details["attributes_url_add_attributes"],
      provider_details["authorize_url"],
      provider_details["oidc_issuer"],
      provider_details["token_request_method"],
      provider_details["token_url"],
    ]
  }
}

resource "aws_cognito_identity_provider" "apple" {
  count = local.apple_enabled ? 1 : 0

  user_pool_id  = aws_cognito_user_pool.main.id
  provider_name = "SignInWithApple"
  provider_type = "SignInWithApple"

  provider_details = {
    client_id        = var.apple_services_id
    team_id          = var.apple_team_id
    key_id           = var.apple_key_id
    private_key      = var.apple_private_key
    authorize_scopes = "email name"
  }

  attribute_mapping = {
    email          = "email"
    email_verified = "email_verified"
    username       = "sub"
  }

  lifecycle {
    ignore_changes = [
      provider_details["attributes_url_add_attributes"],
      provider_details["authorize_url"],
      provider_details["oidc_issuer"],
      provider_details["token_request_method"],
      provider_details["token_url"],
      provider_details["private_key"], # Cognito does not return it
    ]
  }
}

resource "aws_cognito_identity_provider" "amazon" {
  count = local.amazon_enabled ? 1 : 0

  user_pool_id  = aws_cognito_user_pool.main.id
  provider_name = "LoginWithAmazon"
  provider_type = "LoginWithAmazon"

  provider_details = {
    client_id        = var.amazon_client_id
    client_secret    = var.amazon_client_secret
    authorize_scopes = "profile"
  }

  # Login with Amazon has no email_verified claim, so these users are not linked to
  # existing accounts and do not get ride notification emails.
  attribute_mapping = {
    email    = "email"
    username = "user_id"
  }

  lifecycle {
    ignore_changes = [
      provider_details["attributes_url"],
      provider_details["attributes_url_add_attributes"],
      provider_details["authorize_url"],
      provider_details["token_request_method"],
      provider_details["token_url"],
    ]
  }
}

# ---- pre sign-up trigger: link social logins to existing accounts by verified email

data "archive_file" "auth_trigger" {
  type        = "zip"
  source_dir  = "${path.module}/../auth-trigger"
  output_path = "${path.module}/.build/auth-trigger.zip"
}

resource "aws_cloudwatch_log_group" "auth_trigger" {
  name              = "/aws/lambda/conferencerideshare-presignup"
  retention_in_days = 14
}

resource "aws_iam_role" "auth_trigger" {
  name = "conferencerideshare-presignup"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "lambda.amazonaws.com" }
    }]
  })
}

resource "aws_iam_role_policy" "auth_trigger" {
  role = aws_iam_role.auth_trigger.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "${aws_cloudwatch_log_group.auth_trigger.arn}:*"
      },
      {
        Effect   = "Allow"
        Action   = ["cognito-idp:ListUsers", "cognito-idp:AdminLinkProviderForUser"]
        Resource = aws_cognito_user_pool.main.arn
      },
    ]
  })
}

resource "aws_lambda_function" "auth_trigger" {
  function_name    = "conferencerideshare-presignup"
  role             = aws_iam_role.auth_trigger.arn
  runtime          = "nodejs22.x"
  architectures    = ["arm64"]
  handler          = "index.handler"
  filename         = data.archive_file.auth_trigger.output_path
  source_code_hash = data.archive_file.auth_trigger.output_base64sha256
  memory_size      = 128
  timeout          = 5

  depends_on = [aws_cloudwatch_log_group.auth_trigger]
}

resource "aws_lambda_permission" "auth_trigger" {
  statement_id  = "AllowCognito"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.auth_trigger.function_name
  principal     = "cognito-idp.amazonaws.com"
  source_arn    = aws_cognito_user_pool.main.arn
}

output "social_redirect_uri" {
  description = "Register this as the redirect / return URL at Google, Apple and Amazon"
  value       = "https://${aws_cognito_user_pool_domain.main.domain}.auth.${data.aws_region.current.region}.amazoncognito.com/oauth2/idpresponse"
}

output "social_providers_enabled" {
  value = local.social_providers
}
