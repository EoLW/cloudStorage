const path = require("node:path");

module.exports = {
	apps: [
		{
			name: "cloudstorage-server",
			script: path.join(__dirname, "apps/server/dist/index.mjs"),
			cwd: __dirname,
			exec_mode: "fork",
			instances: 1,
			autorestart: true,
			watch: false,
			out_file: path.join(__dirname, "logs/cloudstorage-server-out.log"),
			error_file: path.join(__dirname, "logs/cloudstorage-server-error.log"),
			merge_logs: true,
			time: true,
			env: {
				NODE_ENV: "production",
			},
		},
		{
			name: "cloudstorage-worker",
			script: path.join(__dirname, "apps/server/dist/worker.mjs"),
			cwd: __dirname,
			exec_mode: "fork",
			instances: 1,
			autorestart: true,
			watch: false,
			out_file: path.join(__dirname, "logs/cloudstorage-worker-out.log"),
			error_file: path.join(__dirname, "logs/cloudstorage-worker-error.log"),
			merge_logs: true,
			time: true,
			env: {
				NODE_ENV: "production",
			},
		},
		{
			name: "cloudstorage-web",
			script: path.join(__dirname, "apps/web/scripts/run-next.mjs"),
			args: "start",
			cwd: __dirname,
			exec_mode: "fork",
			instances: 1,
			autorestart: true,
			watch: false,
			out_file: path.join(__dirname, "logs/cloudstorage-web-out.log"),
			error_file: path.join(__dirname, "logs/cloudstorage-web-error.log"),
			merge_logs: true,
			time: true,
			env: {
				NODE_ENV: "production",
			},
		},
	],
};
