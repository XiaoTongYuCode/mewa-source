# Google OAuth verification for self-hosted Mewa

Register the web client under a Google Cloud project you control. Configure its
consent screen, authorized domain and redirect URI for your installation. The
[connector guide](google-connector.md) lists the environment settings, exact
permissions and callback shared by login and connector authorization.

## Preparing the review

1. Publish your own application homepage, terms, privacy policy and support
   contact. Describe the services that process connected data, including any
   model provider, the retention policy and how users request deletion.
2. Verify domain ownership and declare the scopes actually used by your build.
   Basic Google sign-in and optional Gmail/Calendar permissions have distinct
   consent flows. Show them separately in the recording.
3. Use an isolated test account and fictional mail/calendar data. Demonstrate
   permission denial, reading, separate write consent, confirmation and
   disconnection. Keep the unlisted recording, project identifiers, test-account
   details and submission receipts in your private operator records.
4. Review each scope justification and data-handling requirement with the
   services you operate. The hosted site's verification status does not transfer
   to another deployment. The last recorded hosted review (October 2026) had
   unresolved brand and restricted-scope requirements.

See Google's [production readiness guidance](https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification) and [Gmail scope reference](https://developers.google.com/workspace/gmail/api/auth/scopes).
