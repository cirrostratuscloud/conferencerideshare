locals {
  cognito_domain_prefix = "rideshare-cirrostratus"
}

resource "aws_cognito_user_pool" "main" {
  name                     = "conferencerideshare"
  username_attributes      = ["email"]
  auto_verified_attributes = ["email"]
  mfa_configuration        = "OFF"

  # Essentials tier is needed for passwordless sign-in (email code, passkeys).
  user_pool_tier = "ESSENTIALS"

  sign_in_policy {
    allowed_first_auth_factors = ["EMAIL_OTP", "WEB_AUTHN", "PASSWORD"]
  }

  web_authn_configuration {
    relying_party_id  = "${local.cognito_domain_prefix}.auth.${data.aws_region.current.region}.amazoncognito.com"
    user_verification = "preferred"
  }

  password_policy {
    minimum_length    = 10
    require_lowercase = true
    require_uppercase = true
    require_numbers   = true
    require_symbols   = false
  }

  dynamic "email_configuration" {
    for_each = var.cognito_use_ses ? [1] : []
    content {
      email_sending_account = "DEVELOPER"
      source_arn            = aws_sesv2_email_identity.main.arn
      from_email_address    = "Conference Rideshare <noreply@${var.domain_name}>"
    }
  }

  lambda_config {
    pre_sign_up = aws_lambda_function.auth_trigger.arn
  }

  account_recovery_setting {
    recovery_mechanism {
      name     = "verified_email"
      priority = 1
    }
  }
}

resource "aws_cognito_user_group" "admin" {
  name         = "admin"
  user_pool_id = aws_cognito_user_pool.main.id
  description  = "Can create events and manage common places"
}

resource "aws_cognito_user_pool_domain" "main" {
  domain       = local.cognito_domain_prefix
  user_pool_id = aws_cognito_user_pool.main.id

  # 2 = managed login (new sign-in pages); needed for passwordless sign-in.
  managed_login_version = 2
}

# Managed login pages need a branding style per app client.
resource "aws_cognito_managed_login_branding" "web" {
  user_pool_id                = aws_cognito_user_pool.main.id
  client_id                   = aws_cognito_user_pool_client.web.id
  use_cognito_provided_values = true
}

resource "aws_cognito_user_pool_client" "web" {
  name         = "web"
  user_pool_id = aws_cognito_user_pool.main.id

  generate_secret                      = false
  allowed_oauth_flows_user_pool_client = true
  allowed_oauth_flows                  = ["code"]
  allowed_oauth_scopes                 = ["openid", "email", "profile"]
  supported_identity_providers         = concat(["COGNITO"], local.social_providers)
  callback_urls                        = ["https://${var.domain_name}/"]
  logout_urls                          = ["https://${var.domain_name}/"]
  explicit_auth_flows                  = ["ALLOW_REFRESH_TOKEN_AUTH", "ALLOW_USER_AUTH"]
  prevent_user_existence_errors        = "ENABLED"
  enable_token_revocation              = true

  depends_on = [
    aws_cognito_identity_provider.google,
    aws_cognito_identity_provider.apple,
    aws_cognito_identity_provider.amazon,
  ]

  access_token_validity  = 1
  id_token_validity      = 1
  refresh_token_validity = 7

  token_validity_units {
    access_token  = "hours"
    id_token      = "hours"
    refresh_token = "days"
  }
}
