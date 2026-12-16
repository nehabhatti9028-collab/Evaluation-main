

const http = require('node:http');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { io: connect } = require('socket.io-client');
const createApp = require('../src/app');
const setupSocket = require('../src/socket');

// Boots the whole server on a temporary in-memory MongoDB
const startTestServer = async () => {
    let mongod;
    let server;
    let io;

    try {
        mongod = await MongoMemoryServer.create();

        await mongoose.connect(mongod.getUri());

        server = http.createServer(createApp());
        io = setupSocket(server);

        await new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(0, resolve);
        });

        const url = `http://localhost:${server.address().port}`;

        const api = async (method, path, { token, body } = {}) => {
            const res = await fetch(`${url}/api${path}`, {
                method,
                headers: {
                    'Content-Type': 'application/json',
                    ...(token ? { Authorization: `Bearer ${token}` } : {}),
                },
                body: body ? JSON.stringify(body) : undefined,
            });

            return {
                status: res.status,
                body: await res.json(),
            };
        };

        const register = async (name) => {
            const { body } = await api('POST', '/auth/register', {
                body: {
                    name,
                    email: `${name.toLowerCase()}@test.dev`,
                    password: 'password123',
                },
            });

            return {
                token: body.token,
                user: body.user,
            };
        };

        const sockets = [];

        const socketFor = (token) =>
            new Promise((resolve, reject) => {
                const socket = connect(url, {
                    auth: { token },
                    transports: ['websocket'],
                    reconnection: false,
                });

                sockets.push(socket);

                socket.on('connect', () => resolve(socket));
                socket.on('connect_error', reject);
            });

        const waitFor = (socket, event, ms = 3000) =>
            new Promise((resolve, reject) => {
                const timer = setTimeout(() => {
                    reject(new Error(`Timed out waiting for "${event}"`));
                }, ms);

                socket.once(event, (data) => {
                    clearTimeout(timer);
                    resolve(data);
                });
            });

        const stop = async () => {
            sockets.forEach((socket) => socket.close());

            if (io) {
                await new Promise((resolve) => io.close(resolve));
            }

            if (server?.listening) {
                await new Promise((resolve) => server.close(resolve));
            }

            if (mongoose.connection.readyState !== 0) {
                await mongoose.disconnect();
            }

            if (mongod) {
                await mongod.stop();
            }
        };

        return { url, api, register, socketFor, waitFor, stop };
    } catch (error) {
        if (io) {
            await new Promise((resolve) => io.close(resolve));
        }

        if (server?.listening) {
            await new Promise((resolve) => server.close(resolve));
        }

        if (mongoose.connection.readyState !== 0) {
            await mongoose.disconnect();
        }

        if (mongod) {
            await mongod.stop();
        }

        throw error;
    }
};

module.exports = { startTestServer };
