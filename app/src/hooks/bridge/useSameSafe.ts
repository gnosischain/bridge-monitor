import { useBytecode } from 'wagmi'

import { ChainsValues } from '@/src/constants/config/types'
import { useWeb3Connection } from '@/src/providers/web3ConnectionProvider'

/**
 * Whether the connected wallet is the same on both chains: an EOA always is. A contract (a Safe) is
 * not taken to be: the same owners at its address on the other chain prove nothing, since a Safe
 * made with a factory's CREATE `createProxy` can be redeployed there by anyone, with owners or
 * modules its getters don't list. No wallet gives `eoa`, a failed read `notSameSafe`.
 * shortcut: a Safe enters its own address even when it is the same Safe on both chains; proving its
 * CREATE2 setup (creation data from the Safe Transaction Service) would allow `sameSafe` again.
 */
export const useSameSafe = (fromChainId: ChainsValues): 'loading' | 'eoa' | 'notSameSafe' => {
  const { address } = useWeb3Connection()

  const { data: code, isLoading: isLoadingCode } = useBytecode({
    address: address ?? undefined,
    chainId: fromChainId,
  })
  // EIP-7702: an EOA with a delegation has code `0xef0100 || delegate`, still an EOA
  const isEoa = code === null || !!code?.startsWith('0xef0100')

  if (isLoadingCode) return 'loading'
  return !address || isEoa ? 'eoa' : 'notSameSafe'
}
