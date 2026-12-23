/** @type {import('next').NextConfig} */
const nextConfig = {
	output: 'standalone',
	agentRules: false,
	transpilePackages: ['@faker-js/faker'],
	experimental: {
		serverActions: {
			allowedOrigins: ['localhost:3000'],
			bodySizeLimit: '5mb',
		},
	},
};

export default nextConfig;
