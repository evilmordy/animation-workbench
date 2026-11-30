export class AppError extends Error {
  readonly status: number;
  readonly errorCode: string;

  constructor(message: string, status: number, errorCode: string) {
    super(message);
    this.name = "AppError";
    this.status = status;
    this.errorCode = errorCode;
  }
}
