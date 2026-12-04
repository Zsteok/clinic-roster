FROM node:24-slim
WORKDIR /app
COPY --chown=node:node package.json server.ts operations.ts care-services.ts patient-portal.ts hospital-contacts.ts accounts.ts account-delivery.ts ./
COPY --chown=node:node public/ public/
RUN mkdir data && chown node:node data
USER node
ENV BIND_HOST=0.0.0.0
EXPOSE 4173
CMD ["node", "server.ts"]
