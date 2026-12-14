export interface OpenBudgetStatus {
  connected: boolean;
  readVersion?: string;
  readPolicy: "each" | "allow";
  investmentReadPolicy: "each" | "allow";
  signIn: "idle" | "waiting" | "failed";
}
