/**
 * Creates the public test logins listed in the README. Safe to run again.
 *   BASE_URL=https://... npx tsx scripts/demo-accounts.ts
 * The password is public on purpose: these accounts exist only so that reviewers can try the API.
 */
const BASE = (process.env.BASE_URL ?? 'http://localhost:3000').replace(/\/$/, '');
const password = 'tomato-demo';
const accounts = [
  { role: 'customer', name: 'Demo customer', email: 'customer@example.com', location: { lat: 12.9816, lng: 77.5946 } },
  { role: 'restaurant', name: 'Demo restaurant', email: 'restaurant@example.com', location: { lat: 12.9716, lng: 77.5946 } },
  { role: 'rider', name: 'Demo rider', email: 'rider@example.com', capacity: 2 },
];

const post = async (path: string, body: object) => {
  const res = await fetch(BASE + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as any };
};

for (const account of accounts) {
  const made = await post('/api/auth/register', { ...account, password });
  if (made.status !== 201 && made.body.error?.code !== 'EMAIL_TAKEN') throw new Error(`${account.email}: ${JSON.stringify(made)}`);
  const login = await post('/api/auth/login', { email: account.email, password });
  if (login.status !== 200) throw new Error(`cannot log in as ${account.email}: ${JSON.stringify(login)}`);
  console.log(`${account.role.padEnd(10)}  ${account.email.padEnd(24)} id ${login.body.id}`);
}
