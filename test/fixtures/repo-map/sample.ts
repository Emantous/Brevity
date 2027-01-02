interface User { name: string }
export function describe(user: User): string {
  return `${user.name}`;
}
