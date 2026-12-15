# OpenBudget

Use one OpenBudget sign-in to read balances and bank transactions. The **Investor** plan also lets you review brokerage and retirement holdings, trades and dividends. OpenBudget supports US financial institutions. Its [plans](https://www.openbudget.sh/pricing) include a seven-day trial and then a paid subscription unless you cancel.

## Connect

1. In **Skills & Plugins**, add **OpenBudget** and open **Details**.
2. Select **Link or manage accounts**. In [OpenBudget](https://www.openbudget.sh/accounts), choose your institutions and accounts. Skip this step if they are already linked. OpenBudget handles authorization through Plaid. Keep credentials and verification codes out of chat.
3. Back in Unswitch, choose **Sign in to OpenBudget** on the computer running Unswitch. Sign in to the same profile and authorize read access. Unswitch handles the [remote MCP connection](https://www.openbudget.sh/connect-ai/other) and stores tokens in the encrypted vault.
4. Ask “Which accounts have I linked?” Then try “Show last week’s transactions on my checking account.”

Use **Link or manage accounts** again to add more accounts. After syncing, they are available through the same sign-in.

## Investments

Ask “Which positions do I hold in my brokerage accounts?”, “Show my trades and dividends for last month” or “Which investment categories are available?” [OpenBudget's Investor tools](https://github.com/markets-ai/openbudget-mcp#investor-tools) can include linked accounts and assets you added manually. Specify the account when you only want one.

OpenBudget searches investment activity separately from bank transactions. An empty bank search tells you nothing about whether you traded. If data is missing, check your Investor access, profile, account sync and date range in OpenBudget. Option details depend on what your institution supplies. [Plaid updates investment data periodically](https://plaid.com/docs/investments/#investments-updates-and-webhooks), so check the price date before using a value.

## Permissions

Choose separately for **Accounts, balances and bank transactions** and **Investment holdings, activity and categories**. Existing account permissions stay in place. Investment reads start at **Ask every time**.

- **Ask every time** requires approval for each request, including each page. A spoken Yes applies only to that read.
- **Always allow** covers the selected group across all accounts in the profile, including future accounts and manual entries. Model permissions and sensitive data checks still apply. Results can appear in chat history and go to your chosen model.
- **Sensitive data check** controls sending private filters to the linked profile. Calendar dates and pagination alone use the saved read choice. Review any flagged values before sending them. **Always trust** covers lookup filters for both groups, including in enabled schedules. Each group still needs read permission. Revoke trust in **OpenBudget → Details**.
- **Scheduled access** starts off. When **Connections → Scheduled task access → Tools → OpenBudget** is on, tasks can use each group set to **Always allow**. A task that looks up an account before reading its holdings needs both groups. Any remaining approval stops the run.
- **Disconnect** removes the local sign-in and resets read permissions, filter trust and scheduled access. Removing the plugin does the same. To unlink individual accounts or cancel a subscription, use OpenBudget.

Unswitch cannot edit records, change categories, transfer money or place trades. It checks filters against the provider’s current tool schema and rejects unsupported filters before requesting financial data.
