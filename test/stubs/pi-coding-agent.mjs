// The one runtime import index.ts takes from Pi. The tests point it at a temporary folder.
export function getAgentDir() {
	return process.env.PI_CODING_AGENT_DIR;
}
