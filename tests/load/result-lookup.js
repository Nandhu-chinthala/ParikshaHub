// k6 load test: result lookups. Run (Docker):  npm run load
// Stages ramp virtual users up so we can see where latency/errors start to degrade.
import http from 'k6/http';
import { check } from 'k6';

const tokens = JSON.parse(open('./tokens.json'));
const BASE = __ENV.EVAL_URL || 'http://host.docker.internal:4003';
const PEAK = Number(__ENV.PEAK_VUS || 200);

export const options = {
  scenarios: {
    lookups: {
      executor: 'ramping-vus',
      startVUs: 5,
      stages: [
        { duration: '20s', target: Math.round(PEAK / 8) },
        { duration: '20s', target: Math.round(PEAK / 4) },
        { duration: '20s', target: Math.round(PEAK / 2) },
        { duration: '20s', target: PEAK },
        { duration: '20s', target: PEAK },
        { duration: '10s', target: 0 },
      ],
    },
  },
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

export default function () {
  const token = tokens[Math.floor(Math.random() * tokens.length)];
  const res = http.get(`${BASE}/me/result`, { headers: { authorization: `Bearer ${token}` } });
  check(res, { 'status is 200': (r) => r.status === 200, 'has a rank': (r) => r.status !== 200 || r.json('rank') > 0 });
}
