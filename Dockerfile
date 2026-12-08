FROM node:22-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
	chromium \
	fonts-liberation \
	ca-certificates \
	libasound2 \
	&& rm -rf /var/lib/apt/lists/*

ENV CHROME_BIN=/usr/bin/chromium

WORKDIR /usr/src/app

COPY package*.json ./
RUN npm ci

COPY . .
RUN npm run build

CMD ["node", "examples/file.js"]
