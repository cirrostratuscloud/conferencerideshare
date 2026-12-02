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
