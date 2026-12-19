import { networkInterfaces } from "node:os";
import { Address4, Address6 } from "ip-address";

/**
 * Mac のネットワークインターフェースから、拒否対象となる CIDR を重複なく取得する。
 */
export function localNetworks(): string[] {
  const networks = new Set<string>();
  for (const addresses of Object.values(networkInterfaces())) {
    for (const info of addresses ?? []) {
      if (!info.cidr) {
        throw new Error(`Cannot determine network for ${info.address}`);
      }
      const address = info.family === "IPv4" ? new Address4(info.cidr) : new Address6(info.cidr);
      // インターフェースの IP そのものではなく、その IP が属するネットワーク全体を拒否対象にする。
      networks.add(`${address.startAddress().correctForm()}/${address.subnetMask}`);
    }
  }
  // インターフェースの列挙順に依存せず、保存済みのネットワークと比較できる順序にする。
  return [...networks].sort();
}
