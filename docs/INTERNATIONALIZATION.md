# Going international: what exists and what it takes

Honest status: Oja is a **Nigeria-first** product that is production-hardened, not yet multi-market. This is the path.

| Area | Today | To launch in a new country |
|---|---|---|
| Currency | NGN only, amounts stored as integers (minor units) | Add `currency` to Booking/Payment/Payout rows and a per-country config; never mix currencies in one escrow. Paystack supports NGN, GHS, ZAR, KES, USD; for UK/EU/US plug Stripe Connect behind the existing `PaymentProvider` interface (`src/payments`) |
| Payments | Paystack escrow behind `PaymentProvider` | New provider = one class implementing the interface + webhook verification; the booking state machine is provider-agnostic |
| Payouts | Nigerian bank accounts via Paystack transfer recipients | Per-country payout rails (Stripe Connect Express handles KYC + payouts in 40+ countries) |
| Identity/KYC | Manual admin review of uploaded ID | Plug a provider (Smile ID in Africa, Persona/Onfido elsewhere); store only the verdict and a reference |
| Language | English strings in the portals | Introduce `next-intl` per portal; strings are already centralised per component, extract to message catalogs; RTL needs a CSS-logical-properties pass |
| Legal | Draft Terms/Privacy (NDPR-minded) | Local counsel per market; GDPR (EU/UK) needs DPA, lawful basis register, and a DPO decision. The data export endpoint (`GET /users/me/export`) and account deletion already cover access/erasure |
| Time/locale | `Intl` formatting with `en-NG` | Take locale + timezone from the user profile; store UTC (already the case) |
| Maps/locations | Free-text location + service radius | Geocode (Google Places/Mapbox) and add a PostGIS or earth-distance index |
| Support/ops | Support e-mail + admin console + audit log | Add a status page, on-call alerts (health endpoint is ready), and localized support hours |

Ordering that minimises risk: (1) go live in Nigeria with live Paystack, (2) add Ghana/Kenya on the same Paystack stack
(mostly currency + KYC config), (3) only then add a second payment provider for UK/US/EU.
