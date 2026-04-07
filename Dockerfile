FROM node:20-slim

WORKDIR /app

RUN apt-get update && apt-get install -y libvips-dev && rm -rf /var/lib/apt/lists/*

COPY package*.json ./

RUN npm install -g nodemon
RUN npm install
RUN npm rebuild sharp --platform=linux --arch=x64

COPY . .

RUN mkdir -p uploads

EXPOSE 5000
CMD ["npm", "run", "dev"]
