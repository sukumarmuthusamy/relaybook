// The masking corpus, generated from templates with a fixed seed.
//
// Positives are secret-shaped strings in the places they turn up in a coding session:
// a prompt, a command line, a config file, a JSON body. The secret part of each
// template is marked with ⟦ ⟧. Look-alikes are strings that must come through
// untouched: ids, hashes, encoded images, CSS class names, type annotations.
//
// The shapes follow the providers' published token formats. The corpus is written by
// the same people as the rules, so it shows the rules do what they claim, not that
// they catch every secret in the wild.

import { choose, expand, int, pick, seededRng, type Rng } from './template.ts';

export interface Positive {
  family: string;
  text: string;
  secret: string;
}

export interface LookAlike {
  family: string;
  text: string;
}

/** Contexts for a bare token: where a pasted key tends to end up. */
const CONTEXTS: readonly ((s: string) => string)[] = [
  (s) => s,
  (s) => `my key is ${s}, can you check why the call fails?`,
  (s) => `{"apiKey": "${s}", "region": "eu-west-1"}`,
  (s) => `const client = new Client("${s}");`,
  (s) => `export SERVICE_CRED=${s}`,
  (s) => `\`\`\`\n${s}\n\`\`\``,
  (s) => `curl "https://api.example.com/v1/items?key=${s}&limit=10"`,
  (s) => `Use '${s}' for the staging account.`,
];

/** Bare tokens, placed in each of the contexts above. */
const TOKENS: readonly [string, string][] = [
  ['aws-access-key-id', 'AKIA{U16}'],
  ['aws-access-key-id', 'ASIA{U16}'],
  ['gcp-api-key', 'AIza{B35}'],
  ['gcp-oauth-token', 'ya29.{B60-200}'],
  ['gcp-client-secret', 'GOCSPX-{B28}'],
  ['azure-client-secret', '{A3}{D1}Q~{B34}'],
  ['github-token', 'ghp_{A36}'],
  ['github-token', 'ghs_{A36}'],
  ['github-fine-grained-token', 'github_pat_{A22}_{A59}'],
  ['gitlab-token', 'glpat-{B20}'],
  ['anthropic-key', 'sk-ant-api03-{B93}AA'],
  ['openai-key', 'sk-proj-{B48-150}'],
  ['openai-key', 'sk-{A48}'],
  ['openai-key', 'sk-{Y48}'],
  ['huggingface-token', 'hf_{A34}'],
  ['stripe-key', 'sk_live_{A24-99}'],
  ['stripe-key', 'rk_live_{A24}'],
  ['stripe-webhook-secret', 'whsec_{A32}'],
  ['slack-token', 'xoxb-{D10-13}-{D10-13}-{A24}'],
  ['slack-token', 'xoxp-{D10-13}-{D10-13}-{D10-13}-{H32}'],
  ['slack-app-token', 'xapp-1-A{U10}-{D13}-{H64}'],
  ['slack-webhook', 'https://hooks.slack.com/services/T{U10}/B{U10}/{A24}'],
  ['twilio-api-key', 'SK{H32}'],
  ['sendgrid-key', 'SG.{B22}.{B43}'],
  ['npm-token', 'npm_{A36}'],
  ['pypi-token', 'pypi-AgEIcHlwaS5vcmc{B70-150}'],
  ['jwt', 'eyJ{B20-60}.eyJ{B40-200}.{B43}'],
];

/** Secrets that only make sense in a context. The secret is between ⟦ and ⟧. */
const IN_CONTEXT: readonly [string, string][] = [
  ['aws-secret-access-key', 'aws_secret_access_key = ⟦{S40}⟧'],
  ['aws-secret-access-key', 'AWS_SECRET_ACCESS_KEY=⟦{S40}⟧'],
  ['aws-secret-access-key', '{"AccessKeyId": "AKIA{U16}", "SecretAccessKey": "⟦{S40}⟧"}'],
  [
    'azure-storage-key',
    'DefaultEndpointsProtocol=https;AccountName=demo{L4};AccountKey=⟦{S86}==⟧;EndpointSuffix=core.windows.net',
  ],
  [
    'azure-storage-key',
    'Endpoint=sb://ns{L6}.servicebus.windows.net/;SharedAccessKeyName=root;SharedAccessKey=⟦{S43}=⟧',
  ],
  [
    'azure-sas-signature',
    'https://acct{L6}.blob.core.windows.net/data/f.csv?sv=2022-11-02&sp=r&sig=⟦{S43}%3D⟧',
  ],
  [
    'private-key-block',
    '⟦-----BEGIN RSA {PRIVATE} KEY-----\n{S64}\n{S64}\n{S64}\n{S20}==\n-----END RSA {PRIVATE} KEY-----⟧',
  ],
  [
    'private-key-block',
    'here is the key:\n⟦-----BEGIN OPENSSH {PRIVATE} KEY-----\n{S70}\n{S70}\n{S40}\n-----END OPENSSH {PRIVATE} KEY-----⟧\nwhy does ssh reject it?',
  ],
  [
    'private-key-block',
    '⟦-----BEGIN EC {PRIVATE} KEY-----\n{S64}\n{S56}\n-----END EC {PRIVATE} KEY-----⟧',
  ],
  [
    'private-key-block',
    '⟦-----BEGIN ENCRYPTED {PRIVATE} KEY-----\n{S64}\n{S64}\n-----END ENCRYPTED {PRIVATE} KEY-----⟧',
  ],
  [
    'private-key-block',
    '⟦-----BEGIN PGP {PRIVATE} KEY BLOCK-----\n\n{S64}\n{S64}\n=x{A3}\n-----END PGP {PRIVATE} KEY BLOCK-----⟧',
  ],
  [
    'private-key-block',
    'the file got cut off:\n⟦-----BEGIN {PRIVATE} KEY-----\n{S64}\n{S64}\n{S30}⟧\n\nwhat format is this?',
  ],
  [
    'private-key-block',
    '{"type": "service_account", "private_key": "⟦-----BEGIN {PRIVATE} KEY-----\\n{S64}\\n{S64}\\n-----END {PRIVATE} KEY-----⟧\\n"}',
  ],
  ['url-password', 'postgres://app:⟦{A12-24}⟧@db.internal:5432/app'],
  ['url-password', 'mongodb+srv://admin:⟦{A16}⟧@cluster0.{L5}.mongodb.net/?retryWrites=true'],
  ['url-password', 'git clone https://deploy:⟦{A20}⟧@git.example.com/team/repo.git'],
  ['url-password', 'REDIS_URL=redis://:⟦{A24}⟧@cache:6379/0'],
  ['cli-user-password', 'curl -u admin:⟦{A16}⟧ https://ci.example.com/api/json'],
  ['cli-user-password', 'curl --user "ci:⟦{A20}⟧" -X POST https://api.example.com/build'],
  ['docker-login-password', 'docker login -u ci -p ⟦{A20}⟧ registry.example.com'],
  ['docker-login-password', 'docker login --password ⟦{A24}⟧ --username bot ghcr.io'],
  ['docker-config-auth', '{"auths":{"ghcr.io":{"auth":"⟦{S40}=⟧"}}}'],
  ['mysql-password', 'mysql -h db -u root -p⟦{A12}⟧ shop < dump.sql'],
  ['secret-flag', './deploy.sh --env prod --token ⟦{A32}⟧'],
  ['secret-flag', 'vault write auth/userpass/users/ci --password=⟦{A16}⟧'],
  ['secret-flag', "tool configure --api-key '⟦{A40}⟧'"],
  ['secret-flag', 'az ad sp create --client-secret "⟦{A30}⟧"'],
  ['env-assignment', 'DB_PASSWORD=⟦{A10-20}⟧'],
  ['env-assignment', 'STRIPE_SECRET_KEY=⟦{A24}⟧\nSTRIPE_PUBLIC=pk_test_{A10}'],
  ['env-assignment', 'export OPENAI_API_KEY=⟦{A40}⟧'],
  ['secret-assignment', 'password = "⟦{A8-16}⟧"'],
  ['secret-assignment', '{"client_secret": "⟦{A30}⟧", "client_id": "{H16}"}'],
  ['secret-assignment', "const config = { apiKey: '⟦{A32}⟧' };"],
  ['secret-assignment', 'db:\n  password: "⟦{A14}⟧"\n  host: localhost'],
  ['powershell-env', '$env:GITHUB_TOKEN = "⟦{A40}⟧"'],
  ['powershell-secure-string', '$pw = ConvertTo-SecureString "⟦{A16}⟧" -AsPlainText -Force'],
  ['powershell-param', 'Connect-Service -Url https://x.example.com -Token ⟦{A32}⟧'],
  ['authorization-header', 'curl -H "Authorization: Bearer ⟦{B40}⟧" https://api.example.com/me'],
  ['authorization-header', 'Authorization: Basic ⟦{S24}=⟧'],
  ['authorization-header', "headers = {'Authorization': 'token ⟦{H40}⟧'}"],
  ['npmrc-auth', '//registry.example.com/:_auth=⟦{S40}=⟧\nalways-auth=true'],
  ['npmrc-auth', '_password=⟦{S16}⟧'],
  ['bearer-token', 'the gateway logged: Bearer ⟦{B48}⟧ (expired)'],
  ['docker-login-password', 'docker login -u admin -p "⟦{A6} {A6}!⟧" registry.example.com'],
  ['cli-user-password', "curl -u 'ci:⟦{A8} {A4}⟧' https://ci.example.com/api"],
  ['secret-assignment', 'password=⟦db.{W4}{D3}!⟧'],
  ['secret-assignment', 'password=⟦{W11}.{W1}{D1}{W2}⟧ ./run.sh'],
  ['secret-assignment', 'password="⟦{W1}{D1}{W2}!⟧"'],
  ['secret-assignment', 'DB_PASS=⟦{W2}{D2}!⟧'],
  ['password-word', 'password=⟦{W9}⟧'],
  ['password-word', 'PGPASSWORD=⟦{W12}⟧ psql -h db -U app'],
  [
    'putty-private-key',
    '⟦PuTTY-User-Key-File-2: ssh-rsa\nEncryption: none\nComment: rsa-key-{D8}\nPublic-Lines: 2\n{S64}\n{S20}\nPrivate-Lines: 3\n{S64}\n{S64}\n{S30}==\nPrivate-MAC: {H40}⟧',
  ],
  [
    'putty-private-key',
    'the .ppk:\r\n⟦PuTTY-User-Key-File-3: ssh-ed25519\r\nEncryption: none\r\nComment: k\r\nPublic-Lines: 1\r\n{S64}\r\nPrivate-Lines: 1\r\n{S64}\r\nPrivate-MAC: {H64}⟧\r\n',
  ],
  // Text that already holds a masked token, next to or around a real secret.
  ['secret-assignment', 'password="[masked:x]⟦{A16}9⟧"'],
  ['authorization-header', 'Authorization: Bearer [masked:x]_⟦{B32}⟧'],
  ['url-password', 'https://user:[masked:foo]⟦{A14}⟧@example.com/'],
  [
    'private-key-block',
    '-----BEGIN RSA {PRIVATE} KEY-----\nMIIE[masked:x]⟦{S64}\n{S64}==⟧\n-----END RSA {PRIVATE} KEY-----',
  ],
  ['entropy', '"signing_key": "⟦{A32}⟧"'],
  ['entropy', 'X-Api-Key: ⟦{H32}⟧'],
  ['entropy', 'cookie: sessionid=⟦{B32}⟧'],
  ['entropy', 'cookie: sessionid=⟦{Y20}_{Y12}⟧'],
];

const MARK = /⟦([\s\S]*?)⟧/;

function positive(family: string, template: string, rng: Rng): Positive {
  const text = expand(template, rng);
  const m = MARK.exec(text);
  if (m?.[1] === undefined) throw new Error(`corpus: ${family} template has no ⟦ ⟧ mark`);
  return { family, text: text.replace('⟦', '').replace('⟧', ''), secret: m[1] };
}

export function positives(seed = 20261116): Positive[] {
  const rng = seededRng(seed);
  const out: Positive[] = [];
  for (const [family, template] of TOKENS) {
    for (const context of CONTEXTS) out.push(positive(family, context(`⟦${template}⟧`), rng));
  }
  for (const [family, template] of IN_CONTEXT) {
    for (let i = 0; i < 3; i++) out.push(positive(family, template, rng));
  }
  return out;
}

const uuid = (rng: Rng): string =>
  `${pick(rng, '0123456789abcdef', 8)}-${pick(rng, '0123456789abcdef', 4)}-4${pick(rng, '0123456789abcdef', 3)}-${choose(rng, ['8', '9', 'a', 'b'])}${pick(rng, '0123456789abcdef', 3)}-${pick(rng, '0123456789abcdef', 12)}`;

/** Look-alikes: functions so a UUID can be built where a template can't express one. */
const LOOK_ALIKES: readonly [string, (rng: Rng) => string][] = [
  ['uuid', (r) => `session ${uuid(r)} resumed`],
  ['uuid', (r) => `{"sessionId": "${uuid(r)}", "type": "user"}`],
  ['uuid', (r) => `"parentUuid": "${uuid(r)}"`],
  ['uuid', (r) => `"id": "${uuid(r)}"`],
  ['request-id', (r) => expand('"requestId": "req_{A24}"', r)],
  ['tool-id', (r) => expand('"tool_use_id": "toolu_{B24}"', r)],
  ['git-sha', (r) => expand('commit {H40}', r)],
  ['git-sha', (r) => expand('HEAD is now at {H7} fix the flaky test', r)],
  ['git-sha', (r) => expand('Merge {H40} into {H40}', r)],
  ['git-sha', (r) => expand('{"sha": "{H40}", "message": "update deps"}', r)],
  ['git-sha', (r) => expand('git diff {H12}..{H12} -- src/', r)],
  ['base64-image', (r) => expand('data:image/png;base64,{S300}==', r)],
  ['base64-image', (r) => expand('<img src="data:image/jpeg;base64,{S200}">', r)],
  ['base64-text', (r) => expand('{"content": "{S120}", "encoding": "base64"}', r)],
  ['css-hash', (r) => expand('<div class="css-{L6} e{L7}0">', r)],
  ['css-hash', (r) => expand('.sc-{A6} { color: red; }', r)],
  ['css-hash', (r) => expand('styles_button__{A5}', r)],
  ['css-hash', (r) => expand('color: #{H6};', r)],
  ['hex-id', (r) => expand('"id": "{H32}"', r)],
  ['hex-id', (r) => expand('trace_id={H32} span_id={H16}', r)],
  ['hex-id', (r) => expand('docker pull app@sha256:{H64}', r)],
  ['hex-id', (r) => expand('image: node@sha256:{H64}', r)],
  ['integrity', (r) => expand('"integrity": "sha512-{S86}=="', r)],
  ['integrity', (r) => expand('<script src="x.js" integrity="sha384-{S64}"></script>', r)],
  [
    'version',
    (r) =>
      `"version": "${String(int(r, 0, 9))}.${String(int(r, 0, 40))}.${String(int(r, 0, 400))}"`,
  ],
  ['token-count', (r) => `max_tokens: ${String(int(r, 256, 64000))}`],
  [
    'token-count',
    (r) =>
      `"input_tokens": ${String(int(r, 1, 900000))}, "output_tokens": ${String(int(r, 1, 90000))}`,
  ],
  ['token-count', (r) => `MAX_TOKENS=${String(int(r, 100000, 999999))}`],
  ['type-annotation', (r) => expand('token: string; // {L6}', r)],
  ['type-annotation', () => 'password: string | undefined;'],
  ['type-annotation', (r) => expand('const token = await getToken(user{A4});', r)],
  ['type-annotation', () => 'export interface Credentials { username: string; password: string }'],
  ['command', (r) => expand('git push -u origin feature/{L8}', r)],
  ['command', (r) => expand('mkdir -p src/{L6}/{L6}', r)],
  ['command', (r) => expand('npm install -D {L6}@{D1}.{D1}.{D1}', r)],
  ['command', () => 'docker login --password-stdin ghcr.io'],
  ['command', () => 'gh auth login --with-token < token.txt'],
  ['command', () => 'mysql -u root -p app'],
  ['url', (r) => expand('https://github.com/{L8}/{L8}/pull/{D3}', r)],
  ['url', (r) => expand('http://localhost:{D4}/api/{L6}', r)],
  ['url', (r) => expand('git@github.com:{L8}/{L8}.git', r)],
  ['url', (r) => expand('https://user{L4}@example.com/path', r)],
  [
    'public-key',
    (r) => expand('-----BEGIN PUBLIC KEY-----\n{S64}\n{S64}\n-----END PUBLIC KEY-----', r),
  ],
  [
    'public-key',
    (r) => expand('-----BEGIN CERTIFICATE-----\n{S64}\n{S64}\n-----END CERTIFICATE-----', r),
  ],
  ['public-key', (r) => expand('ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI{S43} dev@laptop', r)],
  ['aws-id', (r) => expand('arn:aws:iam::{D12}:role/{A8}', r)],
  ['aws-id', (r) => expand('aws account {D12}', r)],
  ['prose', () => 'The session expired after the token refresh failed, so I reran the tests.'],
  [
    'prose',
    () => 'Bearer authentication is set up in the gateway; the bearer token lives in the header.',
  ],
  ['prose', () => 'Rotate the API key, then update the secret in the vault.'],
  ['prose', (r) => expand('class="sk-{L4}-{L6}"', r)],
  ['config', (r) => expand('"key": "{L6}-{L6}"', r)],
  ['config', () => "key: npm-${{ hashFiles('**/package-lock.json') }}"],
  ['config', () => 'TOKEN: ${{ secrets.NPM_TOKEN }}'],
  ['config', () => 'password: ********'],
  ['config', () => 'api_key = os.environ["API_KEY"]'],
  ['code', () => 'db.connect(user=user, password=password)'],
  ['code', () => 'password=null'],
  ['code', () => 'password = input;'],
  ['code', () => 'if (inputType === "password") {'],
  ['code', (r) => expand('token_count: {D4}', r)],
  ['config', () => 'BYPASS_MODE=fast'],
  ['config', () => 'COMPASS_DIR=north'],
  ['config', () => 'PASSWORD_REQUIRED=true'],
  ['prose', () => 'Open the key in PuTTYgen and save it as a .ppk file.'],
  ['prose', (r) => expand('Tests: {D2} passed, {D1} skipped', r)],
  ['path', (r) => expand('C:\\Users\\dev\\AppData\\Local\\Temp\\{H8}\\out.log', r)],
  ['timestamp', (r) => `"timestamp": ${String(int(r, 1_700_000_000_000, 1_800_000_000_000))}`],
];

export function lookAlikes(seed = 20261117): LookAlike[] {
  const rng = seededRng(seed);
  const out: LookAlike[] = [];
  for (const [family, make] of LOOK_ALIKES) {
    for (let i = 0; i < 6; i++) out.push({ family, text: make(rng) });
  }
  return out;
}
