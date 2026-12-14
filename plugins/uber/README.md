# Uber

Use a personal Uber account to compare fares, request an on-demand ride, check its status or cancel it in chat. Reservations, extra stops, business profiles and scheduled tasks are unavailable.

This plugin uses the unofficial [uber-cli](https://github.com/crafter-station/uber-cli) client. Uber’s private web services can change or block access. Check [Uber’s terms](https://www.uber.com/legal/) and use the integration only if Uber permits it for your account.

## Connect

1. In **Skills & Plugins**, add **Uber** and open **Details**. Unswitch sets up the ride client automatically. If the computer needs a compatible browser, Unswitch downloads and verifies a private copy. You can follow progress or retry in **Details**.
2. Select **Sign in with Uber**. Complete sign-in in the temporary window on the Mac or Linux computer running Unswitch. If you are using a phone, the window still opens on that computer. Enter passwords and verification codes only on Uber’s site.
3. The window closes and **Details** shows your account name. To change accounts, disconnect and sign in again.

You have five minutes to finish. Choose **Cancel** to stop. If sign-in expires or you close the window early, select **Sign in with Uber** again. The host needs a graphical desktop and Unswitch’s normal OS sandbox. No system-wide install or separate browser plugin is needed.

## Request a ride

Try “Compare Uber fares from Seattle Center to Pike Place Market.” Choose an option and ask for a ride. Estimates and previews do not dispatch a car.

- Check the account, resolved pickup and destination, ride type, fare and payment method on screen before approving in text or voice. An approved request can incur a charge. Check ride status to see whether a driver has accepted.
- Cancellation needs its own approval. Uber may charge a cancellation fee even when the amount is unknown.
- If a quote expires, ask for a fresh preview. If a booking or cancellation times out, check the trip in Uber before trying again.

## Permissions and disconnect

In **Details**, choose **Ask every time** (default), **Ask once per chat** or **Always allow** for fares, ride previews and trip status. Revoke a chat under **Connections → Per-chat read access**. These settings never authorize a booking or cancellation.

Connecting checks account details, payment methods and trip count. Unswitch stores the rider name, account binding and sign-in session in its encrypted vault. The temporary browser starts with an empty profile. Login credentials and confirmation tokens stay out of chat.

Uber receives your route. Ride details can reach your chosen model and remain in chat history. Pending approvals stay in memory.

**Disconnect** removes the saved session and read permissions. Active rides continue. If you linked an external profile in an earlier version, disconnecting removes Unswitch’s access and leaves that separate login intact.
