# Browser-side map tiles and place search. API keys are public by design; the
# restrictions limit them to these actions and to requests from our own site.
#
# hashicorp/aws has no API key resource and the awscc (Cloud Control) path
# fails with AccessDenied, so the key is managed with the AWS CLI.
locals {
  location_key_name = "conferencerideshare-web"
  location_restrictions = jsonencode({
    AllowActions = [
      "geo-maps:GetTile",
      "geo-maps:GetStaticMap",
      "geo-places:SearchText",
      "geo-places:Suggest",
      "geo-places:GetPlace",
      "geo-places:ReverseGeocode",
    ]
    AllowResources = [
      "arn:aws:geo-maps:${data.aws_region.current.region}::provider/default",
      "arn:aws:geo-places:${data.aws_region.current.region}::provider/default",
    ]
    AllowReferers = ["https://${var.domain_name}/*"]
  })
}

resource "terraform_data" "location_key" {
  input = {
    name         = local.location_key_name
    restrictions = local.location_restrictions
    profile      = var.aws_profile
    region       = data.aws_region.current.region
  }

  provisioner "local-exec" {
    command = <<-EOT
      if aws location describe-key --profile "$P" --region "$R" --key-name "$N" >/dev/null 2>&1; then
        aws location update-key --profile "$P" --region "$R" --key-name "$N" --no-expiry --force-update --restrictions "$X"
      else
        aws location create-key --profile "$P" --region "$R" --key-name "$N" --no-expiry --restrictions "$X"
      fi >/dev/null
    EOT
    environment = {
      P = self.input.profile
      R = self.input.region
      N = self.input.name
      X = self.input.restrictions
    }
  }

  provisioner "local-exec" {
    when    = destroy
    command = "aws location delete-key --profile \"$P\" --region \"$R\" --key-name \"$N\" --force-delete"
    environment = {
      P = self.input.profile
      R = self.input.region
      N = self.input.name
    }
  }
}

data "external" "location_key" {
  program = ["bash", "-c", "aws location describe-key --profile '${var.aws_profile}' --region '${data.aws_region.current.region}' --key-name '${terraform_data.location_key.output.name}' --query '{key: Key}' --output json"]
}

# Applies restriction changes to the existing key (keeps the key value stable).
resource "terraform_data" "location_key_restrictions" {
  triggers_replace = [local.location_restrictions]

  provisioner "local-exec" {
    command = "aws location update-key --profile \"$P\" --region \"$R\" --key-name \"$N\" --no-expiry --force-update --restrictions \"$X\" >/dev/null"
    environment = {
      P = var.aws_profile
      R = data.aws_region.current.region
      N = terraform_data.location_key.output.name
      X = local.location_restrictions
    }
  }
}
