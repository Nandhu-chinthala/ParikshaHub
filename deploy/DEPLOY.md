# Deploying ParikshaHub to one Linux VM

Tested part: the application stack runs from a fresh clone with `docker compose up -d --build` (see README).
**Not yet tested on a public server:** the Caddy/HTTPS override in this folder. Expect to adjust it.

1. **Create a VM** (Ubuntu 22.04/24.04, 4 GB RAM, 2 vCPU, 40 GB). Open inbound ports **22, 80, 443** only (firewall/security group).
2. **SSH in and install Docker + git**
   ```bash
   curl -fsSL https://get.docker.com | sh
   sudo usermod -aG docker $USER && newgrp docker
   sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile   # building needs the headroom
   ```
3. **Clone and configure**
   ```bash
   git clone https://github.com/Nandhu-chinthala/ParikshaHub.git && cd ParikshaHub
   cp .env.prod.example .env
   nano .env        # set PUBLIC_HOST (domain or <ip-with-dashes>.sslip.io) and replace every CHANGE_ME (openssl rand -hex 24)
   ```
4. **Start**
   ```bash
   docker compose -f docker-compose.yml -f docker-compose.prod.yml --env-file .env up -d --build
   docker compose -f docker-compose.yml -f docker-compose.prod.yml ps        # wait until services are healthy (first build: 10+ min)
   ```
5. **Create the demo exam** (from your laptop, in the repo folder, after `npm install && npm run build`). All three APIs are routed by Caddy:
   ```bash
   export APP_URL=https://$PUBLIC_HOST/api EXAM_URL=https://$PUBLIC_HOST/exam EVAL_URL=https://$PUBLIC_HOST/eval GATEWAY_URL=https://$PUBLIC_HOST/gateway
   export GATEWAY_CONTROL_KEY=<value from the server .env> SEED_PASSWORD=<value from the server .env>
   npm run scenario -- setup-demo
   ```
   (Gap: there is no admin UI for creating an exam yet; `setup-demo` calls the admin API.)
6. **Verify:** open `https://<PUBLIC_HOST>`, log in as `candidate@demo.local` (password = `SEED_PASSWORD`), submit an application, pay, and watch the status change.
7. Put the URL and the demo logins in the README.

Security notes: change every secret; keep `ENABLE_DEV_ENDPOINTS=false`; the gateway simulator control key is embedded in the UI bundle by design (demo-only).
