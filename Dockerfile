# Use official Node.js 20 LTS Alpine image
FROM node:20-alpine

WORKDIR /app

# Copy dependency manifests
COPY package.json package-lock.json* ./

# Install dependencies (clean install)
RUN npm ci || npm install

# Copy application source code
COPY . .

# Build the frontend production assets into /dist
RUN npm run build

# Default environment variables
ENV NODE_ENV=production
ENV PORT=3000

# Expose application port
EXPOSE 3000

# Start production server listening on 0.0.0.0:3000
CMD ["npm", "run", "start"]
