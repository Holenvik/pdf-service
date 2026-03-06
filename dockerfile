FROM mcr.microsoft.com/playwright:v1.49.1-jammy

WORKDIR /app

COPY package.json tsconfig.json ./
RUN npm i

COPY src ./src

ENV NODE_ENV=production
ENV PORT=3000
EXPOSE 3000

RUN npm run build
CMD ["node", "dist/server.js"]