export interface OpenBudgetStatus {
  connected: boolean;
  readPolicy: "each" | "allow";
  signIn: "idle" | "waiting" | "failed";
}
