export class RunError extends Error {
  constructor(
    public readonly kind: "parse" | "analysis" | "runtime",
    message: string,
    public readonly output: string = "",
  ) {
    super(message);
    this.name = "RunError";
  }
}
