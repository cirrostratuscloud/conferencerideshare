variable "aws_profile" {
  type    = string
  default = "shared/AdministratorAccess"
}

variable "domain_name" {
  type    = string
  default = "rideshare.cirrostratus.cloud"
}

variable "aws_account_id" {
  description = "Cirrostratus shared account"
  type        = string
  default     = "194785620116"
}

variable "cognito_use_ses" {
  description = "Send Cognito emails via SES. Enable only after SES production access is granted (sandbox only delivers to verified addresses)."
  type        = bool
  default     = true
}

# ---- social sign-in (leave empty to disable a provider). Set these in terraform.tfvars.

variable "google_client_id" {
  type    = string
  default = ""
}

variable "google_client_secret" {
  type      = string
  default   = ""
  sensitive = true
}

variable "amazon_client_id" {
  description = "Login with Amazon security profile client ID"
  type        = string
  default     = ""
}

variable "amazon_client_secret" {
  type      = string
  default   = ""
  sensitive = true
}

variable "apple_services_id" {
  description = "Sign in with Apple Services ID (used as client_id)"
  type        = string
  default     = ""
}

variable "apple_team_id" {
  type    = string
  default = ""
}

variable "apple_key_id" {
  type    = string
  default = ""
}

variable "apple_private_key" {
  description = "Contents of the .p8 key file"
  type        = string
  default     = ""
  sensitive   = true
}
