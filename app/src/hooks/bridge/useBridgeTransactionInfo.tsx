import { ChainsValues } from '@/src/constants/config/types'
import { skipToken, useQuery } from '@tanstack/react-query'
import { type Abi, type Address, type Hex, encodeAbiParameters, erc20Abi } from 'viem'
import { Token } from '@/types/token'
import { USDC_ETHEREUM, USDC_XDAI_OLD, USDCe_GNOSIS } from '@/src/constants/misc'
import ERC677_abi from '@/src/abis/ERC677.json'
import TransmuterAbi from '@/src/abis/TransmuterEurc'
import { contracts } from '@/src/constants/config/contracts'
import { TOKEN_MODE, useTokenMode } from '@/src/hooks/bridge/useTokenMode'
import { getBridgeCommonInfo } from '@/src/hooks/bridge/utils/getBridgeCommonInfo'
import { useUserTokenBalances } from '@/src/hooks/bridge/useUserTokenBalances'
import {
  type BridgeContractConfig,
  getBridgeContractConfig,
} from '@/src/hooks/bridge/useBridgeContracts'
import { type TxCall, getPublicClient, toCall } from '@/src/lib/web3/transactions'
import { useWeb3Connection } from '@/src/providers/web3ConnectionProvider'
import { isSameString } from '@/src/utils/tools'
import { TRANSMUTER_ADDRESS } from '@/src/constants/misc'
import { chainsConfig } from '@/src/constants/config/chains'
import { USDS_ADDRESS } from '@/src/constants/config/common'

/**
 * isNativeToken && isFromForeign: use wrapAndRelayTokens (nativeOmniBridgeMediator) (no need approve: infinite approve) -> ETH -> WETH
 * isNativeToken && isFromHome && recipient: use relayTokens (homeBridgeErcToNative) (no need approve: infinite approve) -> xDAI -> DAI
 * isNativeToken && isFromHome && !recipient: use sendTransaction (plain native value transfer) (homeBridgeErcToNative) (no need approve: infinite approve) -> xDAI -> DAI
 * !isNativeToken && isFromForeign && !isDAI: use approve and relayTokens (foreignOmniMediator) (never use transfer) -> WETH -> WETH
 * !isNativeToken && isFromForeign && isDAI (receive native-xdai on home ): use approve and relayTokens (foreignBridgeErcToNative) -> DAI -> xDAI
 * !isNativeToken && isFromForeign && isDAI (receive DAI on home): use approve and relayTokens (foreignOmniMediator) -> DAI -> DAI
 * !isNativeToken && isFromHome && recipient (non compatible with ERC677/ERC827): use approve and relayTokens (homeOmniMediator) -> WETH -> WETH
 * !isNativeToken && isFromHome && !recipient (non compatible with ERC677/ERC827): use approve and transfer (from token contract) (homeOmniMediator) -> WETH -> WETH
 * !isNativeToken && isFromHome && recipient (compatible with ERC677/ERC827): use transferAndCall (without approve) (from token contract) (homeOmniMediator) -> WETH -> WETH
 * !isNativeToken && isFromHome && !recipient (compatible with ERC677/ERC827): use transferAndCall (without approve) (from token contract) (homeOmniMediator) -> WETH -> WETH
 * If I want to receive native token on foreign chain, it is possible? -> WETH -> ETH?
 *
 */

/**
 * Wraps and relays a native token from the foreign chain to the home chain (e.g. ETH -> WETH)
 * through the native-token mediator's `wrapAndRelayTokens`. The amount is sent as native value,
 * so no allowance is required.
 */
const handleNativeTokenFromForeign = ({
  amount,
  bridgeConfig,
  walletAddress,
}: {
  bridgeConfig: BridgeContractConfig
  amount: bigint
  walletAddress: string
}): TxCall[] => {
  const address = bridgeConfig.address as Address
  // single-arg `wrapAndRelayTokens(address)` overload; the native token is sent as value
  const args = [walletAddress as Address] as const

  return [
    toCall({
      address,
      abi: bridgeConfig.abi,
      functionName: 'wrapAndRelayTokens',
      args,
      value: amount,
    }),
  ]
}

/**
 * Relays the home chain's native token (xDAI) to the foreign chain through the xDAI bridge — or,
 * when the destination token is USDS, through the dedicated USDS deposit contract. The amount is
 * sent as native value, so no allowance is required.
 */
const handleNativeTokenFromHome = ({
  amount,
  bridgeConfig,
  fromChainId,
  recipient,
  toTokenAddress,
  userAddress,
}: {
  bridgeConfig: BridgeContractConfig
  amount: bigint
  userAddress: string
  fromChainId: ChainsValues
  recipient?: string
  toTokenAddress?: string
}): TxCall[] => {
  // USDS is deposited through the dedicated USDSDeposit contract, not the xDAI bridge.
  if (toTokenAddress && isSameString(toTokenAddress, USDS_ADDRESS)) {
    const usdsDepositAddress = contracts.USDSDeposit.address[fromChainId]
    if (!usdsDepositAddress) {
      throw new Error('USDSDeposit address not configured for this chain')
    }

    const address = usdsDepositAddress as Address
    const abi = contracts.USDSDeposit.abi
    const args = [(recipient || userAddress) as Address] as const

    return [toCall({ address, abi, functionName: 'relayTokens', args, value: amount })]
  }

  const bridgeAddress = bridgeConfig.address as Address

  // With a recipient → HomeBridgeErcToNative.relayTokens(receiver) (payable; xDAI sent as value).
  if (recipient) {
    const args = [recipient as Address] as const

    return [
      toCall({
        address: bridgeAddress,
        abi: bridgeConfig.abi,
        functionName: 'relayTokens',
        args,
        value: amount,
      }),
    ]
  }

  // Without a recipient → plain value transfer to the bridge address.
  return [{ to: bridgeAddress, value: amount }]
}

/**
 * Relays an ERC20 from the foreign chain to the home chain. Covers the OmniBridge mediator
 * variants — ERC677 `transferAndCall`, dedicated-ERC20, and standard `relayTokens` — as well as
 * the native (DAI) bridge path when `isDAI` is set.
 */
const handleERC20TokenFromForeign = ({
  amount,
  bridgeConfig,
  isDAI,
  recipient,
  tokenAddress,
  tokenMode,
  userAddress,
}: {
  bridgeConfig: BridgeContractConfig
  amount: bigint
  tokenAddress: string
  tokenMode: TOKEN_MODE
  recipient: string | undefined
  userAddress: string
  isDAI?: boolean
}): TxCall[] => {
  const bridgeAddress = bridgeConfig.address as Address
  const token = tokenAddress as Address
  const walletAddress = (recipient || userAddress) as Address
  const isDedicatedERC20 = tokenMode === 'D-ERC20'
  const isERC677 = tokenMode === 'ERC677'

  if (isDAI) {
    const receiver = (recipient ? recipient.toLowerCase() : userAddress.toLowerCase()) as Address
    const relayArgs = [receiver, amount] as const

    return [
      toCall({
        address: bridgeAddress,
        abi: bridgeConfig.abi,
        functionName: 'relayTokens',
        args: relayArgs,
      }),
    ]
  }

  // Never use transfer in this case. Always use relayTokens (or transferAndCall for ERC677).
  // For Dedicated ERC20 (D-ERC20) the 2-arg relayTokens(address,uint256) overload is used.
  return [
    isDedicatedERC20
      ? toCall({
          address: bridgeAddress,
          abi: bridgeConfig.abi,
          functionName: 'relayTokens',
          args: [walletAddress, amount],
        })
      : isERC677
        ? toCall({
            address: token,
            abi: ERC677_abi as Abi,
            functionName: 'transferAndCall',
            args: [bridgeAddress, amount, walletAddress],
          })
        : toCall({
            address: bridgeAddress,
            abi: bridgeConfig.abi,
            functionName: 'relayTokens',
            args: [token, walletAddress, amount],
          }),
  ]
}

/**
 * Relays an ERC20 from the home chain to the foreign chain through the OmniBridge mediator.
 * ERC677 tokens use `transferAndCall` and skip the approval; other tokens use `relayTokens`, after
 * the approve getBridgeTx stacks when the allowance is short.
 */
const handleERC20TokenFromHome = ({
  amount,
  bridgeConfig,
  receiveNativeToken,
  recipient,
  toChainId,
  tokenAddress,
  tokenMode,
  userAddress,
}: {
  bridgeConfig: BridgeContractConfig
  amount: bigint
  tokenAddress: string
  tokenMode: TOKEN_MODE
  userAddress: string
  toChainId: ChainsValues
  recipient?: string
  receiveNativeToken?: boolean
}): TxCall[] => {
  // Here we have two cases. If the token is compatible with ERC677/ERC827 we should use transferAndCall method and avoid the approve step.
  const bridgeAddress = bridgeConfig.address as Address
  const token = tokenAddress as Address
  const isERC677 = tokenMode === 'ERC677'
  const isDedicatedERC20 = tokenMode === 'D-ERC20'

  const walletAddress = (recipient || userAddress) as Address

  // byteData info in: https://docs.tokenbridge.net/eth-xdai-amb-bridge/multi-token-extension/transfer-weth-from-xdai-to-eth-on-mainnet
  const bytesData: Hex = receiveNativeToken
    ? (`${contracts.omniBridgeNativeToken.address[toChainId]}${walletAddress.replace('0x', '')}` as Hex)
    : walletAddress

  // ERC20 => tokenAddress.approve(mediator, amount) => mediator.relayTokens(received, amount)
  // ERC677 =>  tokenAddress.transferAndCall(mediator)
  // dedicatedErc20 => mediator.relayTokens(received, amount)

  if (isERC677) {
    const args = [bridgeAddress, amount, bytesData] as const
    return [
      toCall({ address: token, abi: ERC677_abi as Abi, functionName: 'transferAndCall', args }),
    ]
  }

  if (isDedicatedERC20) {
    const args = [walletAddress, amount] as const
    return [
      toCall({
        address: bridgeAddress,
        abi: bridgeConfig.abi,
        functionName: 'relayTokens',
        args,
      }),
    ]
  }

  const relayArgs = [token, (recipient || walletAddress) as Address, amount] as const
  return [
    toCall({
      address: bridgeAddress,
      abi: bridgeConfig.abi,
      functionName: 'relayTokens',
      args: relayArgs,
    }),
  ]
}

/**
 * USDC.e goes to Ethereum as the bridged USDC the transmuter swaps it for: the transmuter's
 * `withdraw`, then that USDC's ERC677 `transferAndCall` to the OmniBridge, which needs no approve.
 * `bridgeConfig` is the bridged USDC's.
 */
const handleUsdceFromHome = ({
  amount,
  bridgeConfig,
  recipient,
  tokenSymbol,
  userAddress,
}: {
  bridgeConfig: BridgeContractConfig
  amount: bigint
  recipient: string | undefined
  tokenSymbol: string
  userAddress: string
}): TxCall[] => [
  {
    ...toCall({
      address: TRANSMUTER_ADDRESS,
      abi: TransmuterAbi,
      functionName: 'withdraw',
      args: [amount],
    }),
    label: `Swap ${tokenSymbol} to USDC`,
  },
  toCall({
    address: USDC_XDAI_OLD,
    abi: ERC677_abi as Abi,
    functionName: 'transferAndCall',
    args: [bridgeConfig.address as Address, amount, recipient || userAddress],
  }),
]

/**
 * Bridges USDC from the foreign chain to the transmuter through the OmniBridge mediator's
 * `relayTokensAndCall`, with the final recipient encoded in the call data.
 */
const handleUsdcFromForeign = ({
  amount,
  bridgeConfig,
  recipient,
  tokenAddress,
  userAddress,
}: {
  bridgeConfig: BridgeContractConfig
  amount: bigint
  tokenAddress: string
  recipient: string | undefined
  userAddress: string
}): TxCall[] => {
  const bridgeAddress = bridgeConfig.address as Address
  const token = tokenAddress as Address
  const walletAddress = recipient || userAddress

  const bytesData = encodeAbiParameters([{ type: 'address' }], [walletAddress as Address])
  const relayArgs = [token, TRANSMUTER_ADDRESS as Address, amount, bytesData] as const

  return [
    toCall({
      address: bridgeAddress,
      abi: bridgeConfig.abi,
      functionName: 'relayTokensAndCall',
      args: relayArgs,
    }),
  ]
}

/**
 * Relays DAI or USDS from the foreign chain through the BridgeRouter's `relayTokens`.
 */
const handleUsdsOrDaiFromForeign = ({
  amount,
  bridgeConfig,
  recipient,
  tokenAddress,
  userAddress,
}: {
  bridgeConfig: BridgeContractConfig
  amount: bigint
  tokenAddress: string
  recipient: string | undefined
  userAddress: string
}): TxCall[] => {
  const bridgeAddress = bridgeConfig.address as Address
  const receiver = (recipient ? recipient.toLowerCase() : userAddress.toLowerCase()) as Address
  const relayArgs = [tokenAddress as Address, receiver, amount] as const

  return [
    toCall({
      address: bridgeAddress,
      abi: bridgeConfig.abi,
      functionName: 'relayTokens',
      args: relayArgs,
    }),
  ]
}

// A gas estimate for the bridge transaction plus the calls that perform it, the approve first when
// one is needed. `calls` is `null` when there is nothing to send (zero amount or no connected
// account). The transaction card sends them (`useTransactionCard`).
type BridgeTxInfo = {
  gasLimit: bigint
  gasPrice: bigint
  calls: TxCall[] | null
}

/**
 * Gas for every call one click sends. A bridge reverts until the approve (or swap) before it has
 * run, so a stack is simulated in order (`eth_simulateV1`) instead of estimated call by call. 0n
 * when the approve fails, which the preview explains; any other failing call is caught by the
 * card's check on send.
 */
const estimateStackGas = async (
  chainId: ChainsValues,
  account: Address,
  approval: TxCall[],
  bridge: TxCall[],
) => {
  const client = getPublicClient(chainId)
  const calls = [...approval, ...bridge].map(({ data, to, value }) => ({ data, to, value }))
  if (calls.length === 1) return client.estimateGas({ account, ...calls[0] })

  const simulation = await client.simulateCalls({ account, calls }).catch((e) => {
    console.error(e)
    return null
  })
  // a node without eth_simulateV1 gets the first call's gas, as before calls were stacked
  if (!simulation) return client.estimateGas({ account, ...calls[0] })
  if (approval.length && simulation.results[0].status === 'failure') return 0n
  return simulation.results.reduce((total, { gasUsed }) => total + gasUsed, 0n)
}

// The transmuter pulls USDC.e to swap it before the bridge; the bridge pulls any other token.
const getSpender = (fromChainId: ChainsValues, toChainId: ChainsValues, tokenAddress: string) =>
  isSameString(tokenAddress, USDCe_GNOSIS)
    ? TRANSMUTER_ADDRESS
    : getBridgeContractConfig(fromChainId, toChainId, tokenAddress).address

export const getBridgeTx = async ({
  account,
  allowance,
  amount,
  fromChainId,
  receiveNativeToken,
  recipient,
  toChainId,
  toTokenAddress,
  tokenAddress,
  tokenMode,
  tokenSymbol,
}: {
  account: string
  amount: bigint
  allowance: bigint
  fromChainId: ChainsValues
  toChainId: ChainsValues
  tokenAddress: string
  tokenMode: TOKEN_MODE
  tokenSymbol: string
  receiveNativeToken?: boolean
  recipient?: string
  toTokenAddress?: string
}): Promise<BridgeTxInfo> => {
  if (amount <= 0n || !account) {
    return {
      gasLimit: 0n,
      gasPrice: 0n,
      calls: null,
    }
  }

  const { isFromHome, isNativeBridge, isNativeToken } = getBridgeCommonInfo({
    fromChainId,
    toChainId,
    tokenAddress,
  })

  const isUsdcEth = isSameString(tokenAddress, USDC_ETHEREUM)
  const isUsdceGnosis = isSameString(tokenAddress, USDCe_GNOSIS)
  const isUsdsEth = isSameString(tokenAddress, chainsConfig[1].bridge.USDS)
  const isDaiEth = isSameString(tokenAddress, chainsConfig[1].bridge.DAI)

  const gasPrice = await getPublicClient(fromChainId).getGasPrice()
  const calls =
    isUsdsEth || isDaiEth
      ? handleUsdsOrDaiFromForeign({
          bridgeConfig: getBridgeContractConfig(fromChainId, toChainId, tokenAddress),
          amount,
          tokenAddress,
          userAddress: account,
          recipient,
        })
      : isUsdceGnosis
        ? handleUsdceFromHome({
            bridgeConfig: getBridgeContractConfig(fromChainId, toChainId, USDC_XDAI_OLD),
            amount,
            tokenSymbol,
            userAddress: account,
            recipient,
          })
        : isUsdcEth
          ? handleUsdcFromForeign({
              bridgeConfig: getBridgeContractConfig(fromChainId, toChainId, tokenAddress),
              amount,
              tokenAddress,
              recipient,
              userAddress: account,
            })
          : isNativeToken
            ? isFromHome
              ? handleNativeTokenFromHome({
                  bridgeConfig: getBridgeContractConfig(fromChainId, toChainId, tokenAddress),
                  amount,
                  recipient,
                  fromChainId,
                  userAddress: account,
                  toTokenAddress,
                })
              : handleNativeTokenFromForeign({
                  bridgeConfig: getBridgeContractConfig(fromChainId, toChainId, tokenAddress),
                  amount,
                  walletAddress: recipient || account,
                })
            : isFromHome
              ? handleERC20TokenFromHome({
                  bridgeConfig: getBridgeContractConfig(fromChainId, toChainId, tokenAddress),
                  amount,
                  tokenAddress,
                  toChainId,
                  tokenMode,
                  userAddress: account,
                  recipient,
                  receiveNativeToken,
                })
              : handleERC20TokenFromForeign({
                  bridgeConfig: getBridgeContractConfig(fromChainId, toChainId, tokenAddress),
                  amount,
                  tokenAddress,
                  tokenMode,
                  recipient,
                  userAddress: account,
                  isDAI: isNativeBridge, // use nativeBridge for DAI
                })

  // the spender pulls the token, so a short allowance is approved first, in the same stack
  const approval =
    tokenMode !== 'ERC677' && amount > allowance
      ? [
          {
            ...toCall({
              address: tokenAddress as Address,
              abi: erc20Abi,
              functionName: 'approve',
              args: [getSpender(fromChainId, toChainId, tokenAddress) as Address, amount],
            }),
            label: `Approve ${tokenSymbol}`,
          },
        ]
      : []

  const stack = [
    ...approval,
    // a handler's own label (USDC.e's swap) wins over the default
    ...calls.map((call) => ({ label: `Bridge to ${chainsConfig[toChainId].name}`, ...call })),
  ]

  return {
    gasLimit: await estimateStackGas(fromChainId, account as Address, approval, calls),
    gasPrice,
    calls: stack,
  }
}

export const useBridgeTransactionInfo = ({
  amount,
  fromChainId,
  receiveNativeToken,
  recipient,
  toChainId,
  toToken,
  token,
  userAddress,
}: {
  userAddress: string
  fromChainId: ChainsValues
  toChainId: ChainsValues
  amount: bigint
  receiveNativeToken: boolean
  recipient?: string
  token: Token
  toToken?: Token
}) => {
  const { isWalletConnected, walletChainId } = useWeb3Connection()
  const isReady = isWalletConnected && walletChainId === fromChainId

  const { data: tokenMode, isLoading: isLoadingTokenMode } = useTokenMode(
    fromChainId,
    toChainId,
    token,
  )
  const { data: userBalancesData } = useUserTokenBalances({
    userAddress: userAddress,
    allowanceAddress: getSpender(fromChainId, toChainId, token.address),
    chainId: fromChainId,
    tokenAddress: token.address,
  })

  const allowance = userBalancesData?.allowance
  const toTokenAddress = toToken ? toToken.address : undefined

  return useQuery({
    queryKey: [
      'bridgeTransactionInfo',
      userAddress,
      fromChainId,
      toChainId,
      token.address,
      toTokenAddress,
      amount.toString(),
      allowance?.toString(),
      recipient,
      tokenMode,
      receiveNativeToken,
    ],
    // an ERC677 token reads as ERC20 until its mode loads, which would stack a needless approve
    queryFn:
      isReady && allowance !== undefined && !isLoadingTokenMode
        ? () =>
            getBridgeTx({
              account: userAddress,
              amount,
              fromChainId,
              toChainId,
              tokenAddress: token.address,
              recipient,
              tokenMode,
              tokenSymbol: token.symbol,
              receiveNativeToken,
              allowance,
              toTokenAddress,
            })
        : skipToken,
    staleTime: 12_000,
    // Throw only when there is nothing to fall back on: a failed background refetch (an RPC blip
    // while the user was on another tab) keeps the last good estimate instead of swapping the
    // bridge button for an error boundary, which is how every other query on the form behaves.
    throwOnError: (_, query) => query.state.data === undefined,
  })
}
