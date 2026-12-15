export interface OpenBudgetStatus {
  connected: boolean;
  readVersion?: string;
  readPolicy: "each" | "allow";
  investmentReadPolicy: "each" | "allow";
  disclosurePolicy: "trust" | "ask";
  signIn: "idle" | "waiting" | "failed";
}
