FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
RUN npm ci
COPY fixtures fixtures
COPY apps apps
RUN npm -w @validoc/web run build
ENV NODE_ENV=production
EXPOSE 3001
CMD ["npm", "-w", "@validoc/server", "run", "start:api"]
