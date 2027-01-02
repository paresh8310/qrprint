// Small circuit breaker for polling. After several failures in a row it
// stops calls for a short time so a dead network does not spam the backend.
export class CircuitBreaker {
  private failures = 0
  private openUntil = 0

  constructor(
    private readonly threshold = 4,
    private readonly cooldownMs = 15000,
  ) {}

  canPass(): boolean {
    return Date.now() >= this.openUntil
  }

  success(): void {
    this.failures = 0
    this.openUntil = 0
  }

  failure(): void {
    this.failures += 1
    if (this.failures >= this.threshold) {
      this.openUntil = Date.now() + this.cooldownMs
      this.failures = 0
    }
  }

  get isOpen(): boolean {
    return Date.now() < this.openUntil
  }
}
