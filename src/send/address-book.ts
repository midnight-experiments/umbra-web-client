/**
 * The address book of Send: named shielded addresses that come with the wallet. None can be added or changed. A wallet
 * is offered the entries of its own network whose address is not its own.
 */

export interface AddressBookEntry {
  readonly name: string;
  /** The network the address belongs to, as Config names it. */
  readonly network: string;
  readonly address: string;
}

/** Test wallets on Preprod. */
export const ADDRESS_BOOK: readonly AddressBookEntry[] = [
  { name: "Wallet Alice", network: "preprod", address: "mn_shield-addr_preprod12kjg9g5m3semj2gwgepst0ly45j6xmkd8q40kuakx3vz2sag8znwetwl5paffs9dl5hy3ut5gxl7tjdxjwcpncqt6wyz0vfz7ul6hgcxvypya" },
  { name: "Wallet Bob", network: "preprod", address: "mn_shield-addr_preprod1kuuqagackcfemrrkannzv0d3t6yr43wkgf7up4dpdg46k823ld2n2qemrs8dzxkz8pcdshh5xhdg2jnm0a2wtdjmmsea20hsw9263vgzuw8t8" },
  { name: "Wallet Charlie", network: "preprod", address: "mn_shield-addr_preprod1c634r9jz3tzc49twj0sv8378muj5us52sfefr6g3rl08qd7dxjsajqdpkd32885wjvrjlnwqft3k422vcf03sk0tr9469cum4mrxgnsn8y03j" },
];

/** The entries a wallet is offered: those of its network, without its own address, in the book's order. */
export function addressBookEntries(ownAddress: string, network: string, book: readonly AddressBookEntry[] = ADDRESS_BOOK): readonly AddressBookEntry[] {
  return book.filter((entry) => entry.network === network && entry.address !== ownAddress);
}
