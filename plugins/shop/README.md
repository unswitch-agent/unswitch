# Shop

Search products, compare prices and variants, check store locations and policies, and prepare checkout handoff links across Shopify stores using Shopify's official public Shop MCP (`https://mcp.shop.com/`).

## Privacy & Security

- **Off by default** (`defaultEnabled: false`) and off by default in scheduled runs.
- **Anonymous access only**: no account sign-in, Shop Pay OAuth token, or API key is required or stored.
- **No payment execution**: `complete_checkout`, account/order reads, and spend permissions/requests are excluded at both the plugin and vault broker layers. Checkout creation and updates always force `reviewer: "human"` and refuse `payment` fields so you complete payment directly in your browser using the returned `continue_url`.
- **Ask-first writes**: `shop_create_cart`, `shop_update_cart`, `shop_create_checkout`, and `shop_update_checkout` always require one-time confirmation.
- **Sensitive-data check**: when a chat holds private context from another source, searches and lookups ask before sending arguments to `https://mcp.shop.com` unless you explicitly enable **Always trust** under **Skills & Plugins → Shop**.
