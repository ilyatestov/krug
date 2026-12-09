const XSS_PATTERN = /<\s*(script|iframe|object|embed|svg)|javascript\s*:|data\s*:\s*text\/html|on\w+\s*=/i;
const USERNAME_PATTERN = /^[A-Za-z0-9_.-]{3,32}$/;
const EMAIL_PATTERN = /^[^\s@]{1,64}@[^\s@]{1,253}\.[^\s@]{2,63}$/;

export const PASSWORD_MIN_LENGTH = 6;

export function sanitizeText(value: string): string {
  if (XSS_PATTERN.test(value)) {
    throw new Error('Текст содержит недопустимые HTML/JS конструкции');
  }
  return value.trim();
}

export function validateUsername(username: string): string {
  if (!USERNAME_PATTERN.test(username)) {
    throw new Error('Имя пользователя: 3-32 символа, только латиница, цифры, . _ -');
  }
  return username;
}

export function validatePasswordStrength(password: string): string {
  if (password.length < PASSWORD_MIN_LENGTH) {
    throw new Error(`Пароль должен быть не короче ${PASSWORD_MIN_LENGTH} символов`);
  }
  return password;
}

export function validateEmail(email: string): string {
  const clean = sanitizeText(email);
  if (!EMAIL_PATTERN.test(clean)) {
    throw new Error('Некорректный формат email');
  }
  return clean;
}

export function parsePositiveInt(value: unknown, label = 'ID'): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new Error(`Некорректный ${label}`);
  }
  return n;
}
