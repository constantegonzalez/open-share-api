FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server.js share-template.html TEMPLATE_CUSTOMIZATION.md README.md ./
EXPOSE 3002
CMD ["node", "server.js"]
