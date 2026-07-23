export interface CreateUserInput {
  email: string;
  name?: string;
  password: string;
  role?: string;
  bio?: string;
  website?: string;
  location?: string;
}

export function validateCreateUser(body: unknown): CreateUserInput | { error: string } {
  const { email, name, password, role, bio, website, location } = body as any;
  if (!email || !password) return { error: 'email and password are required' };
  return { email, name, password, role, bio, website, location };
}
