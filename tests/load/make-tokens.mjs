// Builds a JSON file of candidate JWTs for the load test. It signs tokens with the SAME dev secret the services use
// (read from .env), exactly like the login endpoint would - so the load test exercises the real /me/result path
// without going through (slow, deliberately expensive) scrypt logins for thousands of users.
// Usage: node tests/load/make-tokens.mjs <examId> > tests/load/tokens.json
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import jwt from 'jsonwebtoken';

const examId = process.argv[2];
if (!examId) { console.error('usage: node tests/load/make-tokens.mjs <examId>'); process.exit(2); }
const env = Object.fromEntries(readFileSync('.env', 'utf8').split(/\r?\n/).filter((l) => l && !l.startsWith('#') && l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).trim()]));
const secret = env.JWT_SECRET;
if (!secret) { console.error('JWT_SECRET missing in .env'); process.exit(2); }

const sql = `SELECT rc."candidateId" FROM eval."CandidateResult" cr JOIN eval."ResultRevision" rr ON rr.id = cr."revisionId" JOIN eval."ActiveResult" ar ON ar."activeRevisionId" = rr.id JOIN eval."ResultCandidate" rc ON rc."applicationId" = cr."applicationId" WHERE ar."examId" = '${examId.replace(/[^0-9a-f-]/gi, '')}'`;
const out = execFileSync('docker', ['compose', 'exec', '-T', 'postgres', 'psql', '-U', 'parikshahub', '-d', 'parikshahub', '-At', '-c', sql], { encoding: 'utf8' }); // no shell: keeps the quoted identifiers intact
const ids = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
const tokens = ids.map((cid) => jwt.sign({ role: 'CANDIDATE', cid }, secret, { algorithm: 'HS256', subject: `load-${cid}`, issuer: 'parikshahub', audience: 'parikshahub-api', expiresIn: 3600 }));
process.stdout.write(JSON.stringify(tokens));
console.error(`${tokens.length} candidate tokens for exam ${examId}`);
