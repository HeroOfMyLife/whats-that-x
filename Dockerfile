# Container for Hugging Face Spaces (Docker SDK). Spaces send traffic to port 7860
# (see app_port in README.md) and run the container as user 1000, which is "node" in this image.
FROM node:24-slim

WORKDIR /home/node/app
RUN chown node:node /home/node/app
USER node

# Install dependencies first, so code changes don't reinstall them
COPY --chown=node:node package.json package-lock.json ./
RUN npm ci --include=dev

COPY --chown=node:node . .
RUN npm run build

# Settings come from the Space's Settings -> Variables and secrets (GEMINI_API_KEY etc.), never from a file.
ENV PORT=7860
EXPOSE 7860
CMD ["npm", "start"]
