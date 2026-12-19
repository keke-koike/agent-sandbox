import { networkInterfaces } from "node:os";
import { Address4, Address6 } from "ip-address";

export function localNetworks(): string[] {
  const networks = new Set<string>();
  for (const addresses of Object.values(networkInterfaces())) {
    for (const info of addresses ?? []) {
      if (!info.cidr) {
        throw new Error(`Cannot determine network for ${info.address}`);
      }
      const address = info.family === "IPv4" ? new Address4(info.cidr) : new Address6(info.cidr);
      networks.add(`${address.startAddress().correctForm()}/${address.subnetMask}`);
    }
  }
  return [...networks].sort();
}
