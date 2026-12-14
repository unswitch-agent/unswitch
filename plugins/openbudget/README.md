# OpenBudget

Use one OpenBudget sign-in to read balances and transactions across linked banks and cards. OpenBudget supports US financial institutions. Its [plans](https://www.openbudget.sh/pricing) include a seven-day trial and then a paid subscription unless you cancel.

## Connect

1. In **Skills & Plugins**, add **OpenBudget** and open **Details**.
2. Select **Link or manage banks**. In [OpenBudget](https://www.openbudget.sh/accounts), choose the banks and accounts to link. Skip this step if they are already linked. OpenBudget handles bank authorization through Plaid. Keep credentials and verification codes out of chat.
3. Back in Unswitch, choose **Sign in to OpenBudget** on the computer running Unswitch. Sign in to the same profile and authorize read access. Unswitch handles the [remote MCP connection](https://www.openbudget.sh/connect-ai/other) and stores tokens in the encrypted vault.
4. Ask “Which accounts have I linked?” Then try “Show last week’s transactions on my checking account.”

To add another bank or card, use **Link or manage banks** again. After syncing, the new accounts are available through the same sign-in. If data is missing, check the profile, connection status and initial sync in OpenBudget. Ask for a specific account and period to narrow a large result.

## Permissions

- **Ask every time** is the default. Each request to list accounts or read a page of transactions needs approval. A spoken Yes applies only to the current read.
- **Always allow** covers those reads for all accounts in the connected profile, including later additions. Model permissions and sensitive data checks still apply. Results can appear in chat history and go to your chosen model.
- **Scheduled access** starts off. To allow unattended reads, choose **Always allow** and enable **Connections → Scheduled task access → Tools → OpenBudget**. Any remaining approval stops the run.
- **Disconnect** removes the local sign-in and resets read and scheduled permissions. Removing the plugin does the same. To unlink individual banks or cancel a subscription, use OpenBudget.

Unswitch allows only [account listing and transaction search](https://github.com/markets-ai/openbudget-mcp). It cannot edit transactions, change categories, transfer money or place trades. It checks filters against the provider’s current tool schema and rejects unsupported filters before requesting financial data.
