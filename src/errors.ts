export class AppError extends Error {
  status: number
  code: string
  details?: unknown
  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message)
    this.status = status
    this.code = code
    this.details = details
  }
}
export const badRequest = (code: string, msg: string, details?: unknown) => new AppError(400, code, msg, details)
export const unauthorized = (msg = 'Missing or invalid token', code = 'UNAUTHORIZED') => new AppError(401, code, msg)
export const forbidden = (msg = 'You are not allowed to do this') => new AppError(403, 'FORBIDDEN', msg)
export const notFound = (what: string) => new AppError(404, 'NOT_FOUND', `${what} not found`)
export const conflict = (code: string, msg: string, details?: unknown) => new AppError(409, code, msg, details)
