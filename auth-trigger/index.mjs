// Cognito pre sign-up trigger.
// When someone signs in with Google/Apple for the first time and an email+password
// account with the same *verified* email already exists, link the social login to
// that account, so they keep their rides and admin rights instead of getting a
// second, empty account.
import {
  CognitoIdentityProviderClient,
  ListUsersCommand,
  AdminLinkProviderForUserCommand,
} from "@aws-sdk/client-cognito-identity-provider";

const cognito = new CognitoIdentityProviderClient({});

export const handler = async (event) => {
  if (event.triggerSource !== "PreSignUp_ExternalProvider") return event;
  try {
    await linkToExistingUser(event);
  } catch (e) {
    // Never block a sign-in because linking failed; worst case is a separate account.
    console.error("linking failed", e.name, e.message);
  }
  return event;
};

async function linkToExistingUser(event) {
  const attrs = event.request.userAttributes ?? {};
  const email = String(attrs.email ?? "").toLowerCase();
  // Only trust emails the provider says are verified; otherwise anyone could
  // claim someone else's address and take over their account.
  if (!email || attrs.email_verified !== "true" || /["\\]/.test(email)) return;

  // userName looks like "Google_1234567890".
  const i = event.userName.indexOf("_");
  const providerName = event.userName.slice(0, i);
  const providerUserId = event.userName.slice(i + 1);

  const { Users = [] } = await cognito.send(
    new ListUsersCommand({ UserPoolId: event.userPoolId, Filter: `email = "${email}"` }),
  );
  const native = Users.find(
    (u) =>
      u.UserStatus !== "EXTERNAL_PROVIDER" &&
      u.Attributes?.some((a) => a.Name === "email_verified" && a.Value === "true"),
  );
  if (!native) return;

  await cognito.send(
    new AdminLinkProviderForUserCommand({
      UserPoolId: event.userPoolId,
      DestinationUser: { ProviderName: "Cognito", ProviderAttributeValue: native.Username },
      SourceUser: {
        ProviderName: providerName,
        ProviderAttributeName: "Cognito_Subject",
        ProviderAttributeValue: providerUserId,
      },
    }),
  );
  console.log(`linked ${providerName} login to existing user ${native.Username}`);
}
