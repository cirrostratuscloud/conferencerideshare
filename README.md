# Conference Rideshare

Find other people going from your hotel to the venue (or anywhere else) and share the Uber/Lyft instead of every car carrying one person.

Live at https://rideshare.cirrostratus.cloud/ for AWS re:Invent 2026. Proudly vibecoded with [Kiro](https://kiro.dev).

## Features
- Offer seats or ask for a ride, leaving **now**, **within 10 minutes** or at a **scheduled** date and time.
- Pick from a curated list of common places (hotels, venues, airport) or search any address.
- Map of common places and ride pickups.
- Join an offered ride (seat counts enforced); contact details are only shown to the driver and riders who joined.
- Admins create events and manage the common places per event.

## Architecture
All serverless on AWS:

- **CloudFront** serves the static app from **S3** and routes `/api/*` to an **API Gateway HTTP API**.
- **Cognito** user pool with the hosted UI (code + PKCE); the API uses a JWT authorizer. Members of the `admin` group get the admin screens.
- One **Lambda** (Node.js, `api/index.mjs`) with a single **DynamoDB** table. Rides expire through DynamoDB TTL.
- **Amazon Location Service** for map tiles and address search, using a referer-restricted API key.
- **SES** for sign-up and password-reset email.

```
web/    static single-page app (no build step), MapLibre GL for the map
api/    Lambda handler, AWS SDK v3 (provided by the Lambda runtime)
infra/  OpenTofu for everything above, plus seed data for the first event
```

## Deploying

Requires OpenTofu and the AWS CLI (the Location API key is managed through the CLI).
Set `aws_profile`, `aws_account_id` and `domain_name` in `infra/variables.tf` (or with `-var`), then:

    cd infra
    tofu init
    tofu apply

The first apply creates the Route 53 hosted zone; delegate it from the parent zone (see the `name_servers` output) so the ACM certificate can validate.
`tofu apply` also uploads `web/` and the Lambda code, so it is the deploy command for app changes too.
SES starts in the sandbox: request production access, then keep `cognito_use_ses = true` (set it to `false` until then).

`web/config.json` is generated at deploy time and contains `clientId`, `authDomain`, `region` and `mapKey`.

## Making someone admin

    aws cognito-idp admin-add-user-to-group \
      --user-pool-id <pool-id> --username <email> --group-name admin

The user signs out and in again to see the Admin tab.
