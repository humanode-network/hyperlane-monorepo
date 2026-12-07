import {
  BigNumber,
  Contract,
  ContractFactory,
  ContractReceipt,
  ContractTransaction,
  PopulatedTransaction,
  Signer,
  Wallet,
  providers,
  utils,
} from 'ethers';
import { Logger } from 'pino';
import {
  ContractFactory as ZKSyncContractFactory,
  Provider as ZKSyncProvider,
  Wallet as ZKSyncWallet,
} from 'zksync-ethers';

import { ZKSyncArtifact } from '@humanode-hyperlane/core';
import {
  Address,
  ProtocolType,
  TransactionSubmission,
  TransactionSubmissionError,
  type TransactionSubmissionOptions,
  addBufferToGasLimit,
  assert,
  pick,
  rootLogger,
  sleep,
  timeout,
} from '@humanode-hyperlane/utils';

import { submitEvmLikeTransaction } from '../signers/evm/transaction.js';
import { testChainMetadata, testChains } from '../consts/testChains.js';
import { ChainMetadataManager } from '../metadata/ChainMetadataManager.js';
import {
  ChainMetadata,
  ChainTechnicalStack,
  EthJsonRpcBlockParameterTag,
} from '../metadata/chainMetadataTypes.js';
import { ChainMap, ChainName, ChainNameOrId } from '../types.js';

import { AnnotatedEV5Transaction } from './ProviderType.js';
import { ProviderBuilderFn } from './builders/types.js';
import { defaultProviderBuilder } from './builders/ethersV5.js';
import { defaultTronEthersProviderBuilder } from './builders/tron.js';
import { defaultZKProviderBuilder } from './builders/zksync.js';
import { SeismicSigner } from './SeismicSigner.js';

type Provider = providers.Provider | ZKSyncProvider;

const DEFAULT_CONFIRMATION_TIMEOUT_MS = 300_000;
const DEFAULT_MIN_CONFIRMATION_TIMEOUT_MS = 300_000;
// The gas limit of an initialize transaction sent together with its contract's
// creation (handleDeployAndInitialize), which cannot be estimated. Several
// times what the initializers of the core and of the token routers use.
export const PAIRED_INITIALIZE_GAS_LIMIT = 1_500_000;
const INITIAL_RECEIPT_POLL_INTERVAL_MS = 100;

// Preserve ethers' replacement detection while polling its non-blocking
// zero-confirmation receipt probe more frequently than the default interval.
async function waitForInitialReceipt(
  response: ContractTransaction,
  provider: Provider,
  timeoutMs: number,
): Promise<ContractReceipt> {
  let shouldPoll = true;
  const replacementAwareReceipt = response.wait(1);
  const fastReceipt = async (): Promise<ContractReceipt> => {
    while (shouldPoll) {
      // ContractTransaction.wait(0) attempts to parse receipt.logs even when
      // ethers' provider-level wait returns null. Probe the provider first so
      // the contract wrapper only runs after the transaction is included.
      const receipt = await provider.getTransactionReceipt(response.hash);
      if (receipt) {
        const contractReceipt = await response.wait(0);
        assert(
          contractReceipt,
          `Transaction ${response.hash} was not included`,
        );
        return contractReceipt;
      }
      await sleep(INITIAL_RECEIPT_POLL_INTERVAL_MS);
    }

    return replacementAwareReceipt;
  };

  try {
    return await timeout(
      Promise.race([fastReceipt(), replacementAwareReceipt]),
      timeoutMs,
      `Timeout (${timeoutMs}ms) waiting for initial inclusion for tx ${response.hash}`,
    );
  } finally {
    shouldPoll = false;
  }
}

export interface MultiProviderOptions {
  logger?: Logger;
  providers?: ChainMap<Provider>;
  providerBuilder?: ProviderBuilderFn<Provider>;
  signers?: ChainMap<Signer>;
  minConfirmationTimeoutMs?: number;
}

export interface SendTransactionOptions extends TransactionSubmissionOptions {
  /** @deprecated Automatic re-signing can duplicate a landed transaction; true is rejected. */
  enableBlockhashResubmit?: boolean;
  /**
   * Number of confirmations to wait for, or a block tag like "finalized" or "safe".
   * If not provided, uses chain metadata's blocks.confirmations (default: 1).
   */
  waitConfirmations?: number | EthJsonRpcBlockParameterTag;
  /**
   * Timeout in ms when waiting for confirmations.
   * Default: max(2 × confirmations × estimateBlockTime, 30s) when available, otherwise 300000 (5 min).
   */
  timeoutMs?: number;
}

/**
 * A utility class to create and manage providers and signers for multiple chains
 * @typeParam MetaExt - Extra metadata fields for chains (such as contract addresses)
 */
export class MultiProvider<MetaExt = {}> extends ChainMetadataManager<MetaExt> {
  readonly providers: ChainMap<Provider>;
  readonly providerBuilder: ProviderBuilderFn<Provider>;
  signers: ChainMap<Signer>;
  useSharedSigner = false; // A single signer to be used for all chains
  readonly logger: Logger;

  /**
   * Create a new MultiProvider with the given chainMetadata,
   * or the SDK's default metadata if not provided
   */
  constructor(
    chainMetadata: ChainMap<ChainMetadata<MetaExt>>,
    readonly options: MultiProviderOptions = {},
  ) {
    super(chainMetadata, options);
    this.logger =
      options?.logger ||
      rootLogger.child({
        module: 'MultiProvider',
      });
    this.providers = options?.providers || {};
    this.providerBuilder = options?.providerBuilder || defaultProviderBuilder;
    this.signers = options?.signers || {};
  }

  override addChain(metadata: ChainMetadata<MetaExt>): void {
    super.addChain(metadata);
    if (this.useSharedSigner) {
      const signers = Object.values(this.signers);
      if (signers.length > 0) {
        this.setSharedSigner(signers[0]);
      }
    }
  }

  override extendChainMetadata<NewExt = {}>(
    additionalMetadata: ChainMap<NewExt>,
  ): MultiProvider<MetaExt & NewExt> {
    const newMetadata = super.extendChainMetadata(additionalMetadata).metadata;
    return new MultiProvider(newMetadata, this.options);
  }

  /**
   * Get an Ethers provider for a given chain name or domain id
   */
  tryGetProvider(chainNameOrId: ChainNameOrId): Provider | null {
    const metadata = this.tryGetChainMetadata(chainNameOrId);
    if (!metadata) return null;
    const { name, rpcUrls, protocol, technicalStack } = metadata;

    if (this.providers[name]) return this.providers[name];

    if (testChains.includes(name)) {
      if (technicalStack === ChainTechnicalStack.ZkSync) {
        this.providers[name] = new ZKSyncProvider('http://127.0.0.1:8011', 260);
      } else {
        this.providers[name] = new providers.JsonRpcProvider(
          'http://127.0.0.1:8545',
          31337,
        );
      }
    } else if (rpcUrls.length) {
      if (technicalStack === ChainTechnicalStack.ZkSync) {
        this.providers[name] = defaultZKProviderBuilder(metadata);
      } else if (protocol === ProtocolType.Tron) {
        this.providers[name] = defaultTronEthersProviderBuilder(metadata);
      } else {
        this.providers[name] = this.providerBuilder(metadata);
      }
    } else {
      return null;
    }

    return this.providers[name];
  }

  /**
   * Get an Ethers provider for a given chain name or domain id
   * @throws if chain's metadata has not been set
   */
  getProvider(chainNameOrId: ChainNameOrId): Provider {
    const provider = this.tryGetProvider(chainNameOrId);
    if (!provider)
      throw new Error(`No chain metadata set for ${chainNameOrId}`);
    return provider;
  }

  /**
   * Sets an Ethers provider for a given chain name or domain id
   * @throws if chain's metadata has not been set
   */
  setProvider(chainNameOrId: ChainNameOrId, provider: Provider): Provider {
    const chainName = this.getChainName(chainNameOrId);
    this.providers[chainName] = provider;
    const signer = this.signers[chainName];
    if (signer && signer.provider && !this.useSharedSigner) {
      try {
        this.setSigner(chainName, signer.connect(provider));
      } catch (e: unknown) {
        // JsonRpcSigner throws UNSUPPORTED_OPERATION for .connect();
        // use a type guard instead of `as` cast to safely access .code
        const code =
          typeof e === 'object' && e !== null && 'code' in e
            ? String((e as Record<string, unknown>).code)
            : undefined;
        if (code !== 'UNSUPPORTED_OPERATION') {
          throw e;
        }
      }
    }
    return provider;
  }

  /**
   * Sets Ethers providers for a set of chains
   * @throws if chain's metadata has not been set
   */
  setProviders(providers: ChainMap<Provider>): void {
    for (const chain of Object.keys(providers)) {
      this.setProvider(chain, providers[chain]);
    }
  }

  /**
   * Get an Ethers signer for a given chain name or domain id
   * If signer is not yet connected, it will be connected
   */
  tryGetSigner(chainNameOrId: ChainNameOrId): Signer | null {
    const chainName = this.tryGetChainName(chainNameOrId);
    if (!chainName) return null;
    const signer = this.signers[chainName];
    if (!signer) return null;
    if (signer.provider) return this.maybeWrapSeismicSigner(chainName, signer);
    // Auto-connect the signer for convenience
    const provider = this.tryGetProvider(chainName);
    if (!provider) return signer;
    const connected = signer.connect(provider);
    // Only cache when not using a shared signer. In shared-signer mode,
    // caching pins the signer to this provider; setProvider() skips
    // reconnection when useSharedSigner is true, so the cached signer
    // would go stale after a provider swap.
    if (!this.useSharedSigner) {
      this.signers[chainName] = connected;
    }
    return this.maybeWrapSeismicSigner(chainName, connected);
  }

  /**
   * Wraps a connected signer in a SeismicSigner for Seismic chains, so that
   * gas estimation (and static calls) for owner-gated functions are sent as
   * signed reads. No-op for non-Seismic chains or already-wrapped signers.
   */
  maybeWrapSeismicSigner(chainName: ChainName, signer: Signer): Signer {
    const metadata = this.tryGetChainMetadata(chainName);
    if (
      metadata?.technicalStack !== ChainTechnicalStack.Seismic ||
      SeismicSigner.is(signer) ||
      !signer.provider
    ) {
      return signer;
    }
    const rpcUrl = metadata.rpcUrls?.[0]?.http;
    if (!rpcUrl) return signer;
    const wrapped = new SeismicSigner(signer, {
      chainId: Number(metadata.chainId),
      rpcUrl,
      name: metadata.name,
    });
    if (!this.useSharedSigner) {
      this.signers[chainName] = wrapped;
    }
    return wrapped;
  }

  /**
   * Get an Ethers signer for a given chain name or domain id
   * If signer is not yet connected, it will be connected
   * @throws if chain's metadata or signer has not been set
   */
  getSigner(chainNameOrId: ChainNameOrId): Signer {
    const signer = this.tryGetSigner(chainNameOrId);
    if (!signer) throw new Error(`No chain signer set for ${chainNameOrId}`);
    return signer;
  }

  /**
   * Get an Ethers signer for a given chain name or domain id
   * @throws if chain's metadata or signer has not been set
   */
  async getSignerAddress(chainNameOrId: ChainNameOrId): Promise<Address> {
    const signer = this.getSigner(chainNameOrId);
    const address = await signer.getAddress();
    return address;
  }

  /**
   * Sets an Ethers Signer for a given chain name or domain id
   * @throws if chain's metadata has not been set or shared signer has already been set
   */
  setSigner(chainNameOrId: ChainNameOrId, signer: Signer): Signer {
    if (this.useSharedSigner) {
      throw new Error('MultiProvider already set to use a shared signer');
    }
    const chainName = this.getChainName(chainNameOrId);
    this.signers[chainName] = signer;
    if (signer.provider && !this.providers[chainName]) {
      this.providers[chainName] = signer.provider;
    }
    return signer;
  }

  /**
   * Sets Ethers Signers for a set of chains
   * @throws if chain's metadata has not been set or shared signer has already been set
   */
  setSigners(signers: ChainMap<Signer>): void {
    if (this.useSharedSigner) {
      throw new Error('MultiProvider already set to use a shared signer');
    }
    for (const chain of Object.keys(signers)) {
      const chainName = this.getChainName(chain);
      this.signers[chainName] = signers[chain];
    }
  }

  /**
   * Gets the Signer if it's been set, otherwise the provider
   */
  tryGetSignerOrProvider(
    chainNameOrId: ChainNameOrId,
  ): Signer | Provider | null {
    return (
      this.tryGetSigner(chainNameOrId) || this.tryGetProvider(chainNameOrId)
    );
  }

  /**
   * Gets the Signer if it's been set, otherwise the provider
   * @throws if chain metadata has not been set
   */
  getSignerOrProvider(chainNameOrId: ChainNameOrId): Signer | Provider {
    return this.tryGetSigner(chainNameOrId) || this.getProvider(chainNameOrId);
  }

  /**
   * Sets Ethers Signers to be used for all chains
   * Any subsequent calls to getSigner will return given signer
   * Setting sharedSigner to null clears all signers
   */
  setSharedSigner(sharedSigner: Signer | null): Signer | null {
    if (!sharedSigner) {
      this.useSharedSigner = false;
      this.signers = {};
      return null;
    }
    this.useSharedSigner = true;
    for (const chain of this.getKnownChainNames()) {
      this.signers[chain] = sharedSigner;
    }
    return sharedSigner;
  }

  /**
   * Create a new MultiProvider from the intersection
   * of current's chains and the provided chain list
   */
  override intersect(
    chains: ChainName[],
    throwIfNotSubset = false,
  ): {
    intersection: ChainName[];
    result: MultiProvider<MetaExt>;
  } {
    const { intersection, result } = super.intersect(chains, throwIfNotSubset);
    const multiProvider = new MultiProvider(result.metadata, {
      ...this.options,
      providers: pick(this.providers, intersection),
      signers: pick(this.signers, intersection),
    });
    return { intersection, result: multiProvider };
  }

  /**
   * Get a block explorer URL for given chain's address
   */
  override async tryGetExplorerAddressUrl(
    chainNameOrId: ChainNameOrId,
    address?: string,
  ): Promise<string | null> {
    if (address) return super.tryGetExplorerAddressUrl(chainNameOrId, address);
    const signer = this.tryGetSigner(chainNameOrId);
    if (signer) {
      const signerAddr = await signer.getAddress();
      return super.tryGetExplorerAddressUrl(chainNameOrId, signerAddr);
    }
    return null;
  }

  /**
   * Get the latest block range for a given chain's RPC provider
   */
  async getLatestBlockRange(
    chainNameOrId: ChainNameOrId,
    rangeSize = this.getMaxBlockRange(chainNameOrId),
  ): Promise<{ fromBlock: number; toBlock: number }> {
    const toBlock = await this.getProvider(chainNameOrId).getBlock('latest');
    assert(toBlock, `Unable to fetch latest block for ${chainNameOrId}`);
    const fromBlock = Math.max(toBlock.number - rangeSize, 0);
    return { fromBlock, toBlock: toBlock.number };
  }

  /**
   * Get the transaction overrides for a given chain name or domain id
   * @throws if chain's metadata has not been set
   */
  getTransactionOverrides(
    chainNameOrId: ChainNameOrId,
  ): Partial<providers.TransactionRequest> {
    const { deploymentGasLimitFallback: _, ...overrides } =
      this.getChainMetadata(chainNameOrId)?.transactionOverrides ?? {};
    return overrides;
  }

  /**
   * Deploys a contract and initializes it with two transactions from the same
   * account at the same fees, sent without waiting for the creation to be
   * mined first, so that both land in the same block. A signer that holds its
   * key signs both before sending either and sends them at the same moment; on
   * a Substrate chain the creation is handed to the node first.
   *
   * A contract that is created and only then initialized, a few seconds
   * later, is anyone's to initialize in between: whoever calls `initialize`
   * first owns it. Sent this way, the only transactions that can run between
   * the two are ones already ordered between them in that block.
   *
   * The initialize transaction's gas cannot be estimated, the contract not
   * existing yet; it is sent with `PAIRED_INITIALIZE_GAS_LIMIT`, or the
   * chain's `transactionOverrides.gasLimit`.
   *
   * Not for ZkSync or Tron, whose deployments go through their own deployers.
   *
   * @throws if either transaction fails, unless the initialization failed
   * because the contract's constructor disabled its initializers; any other
   * initialization that fails after a creation that succeeded means someone
   * else may have initialized the contract, which must not be used
   */
  async handleDeployAndInitialize<F extends ContractFactory>(
    chainNameOrId: ChainNameOrId,
    factory: F,
    params: Parameters<F['deploy']>,
    initialize: { fnSignature: string; args: readonly unknown[] },
  ): Promise<Awaited<ReturnType<F['deploy']>>> {
    const overrides = this.getTransactionOverrides(chainNameOrId);
    const signer = this.getSigner(chainNameOrId);
    const metadata = this.getChainMetadata(chainNameOrId);
    const { protocol, technicalStack, contractsVariant } = metadata;
    assert(
      technicalStack !== ChainTechnicalStack.ZkSync &&
        protocol !== ProtocolType.Tron,
      `handleDeployAndInitialize does not support ${metadata.name}`,
    );

    const resolved =
      contractsVariant === 'paris'
        ? await this.resolveParisFactory(factory)
        : factory;
    const contractFactory = resolved.connect(signer);

    const rawOverrides = metadata.transactionOverrides ?? {};
    let deployGasLimit: BigNumber;
    try {
      deployGasLimit = addBufferToGasLimit(
        await signer.estimateGas(
          contractFactory.getDeployTransaction(...params),
        ),
      );
    } catch (e) {
      const fallback =
        rawOverrides.deploymentGasLimitFallback ?? overrides.gasLimit;
      if (fallback == null) throw e;
      deployGasLimit = BigNumber.from(fallback);
    }

    // The chain's overrides without their fees: the initialization takes the
    // creation's own, in the creation's transaction type.
    const {
      gasPrice: _gasPrice,
      maxFeePerGas: _maxFeePerGas,
      maxPriorityFeePerGas: _maxPriorityFeePerGas,
      type: _type,
      ...overridesWithoutFees
    } = overrides;
    // The same fees as the creation, so that no transaction can be ordered
    // between the two by paying a fee between theirs.
    const feesOf = (
      tx: Pick<
        providers.TransactionRequest,
        'gasPrice' | 'maxFeePerGas' | 'maxPriorityFeePerGas'
      >,
    ) =>
      tx.maxFeePerGas != null && tx.maxPriorityFeePerGas != null
        ? {
            type: 2,
            maxFeePerGas: tx.maxFeePerGas,
            maxPriorityFeePerGas: tx.maxPriorityFeePerGas,
          }
        : { gasPrice: tx.gasPrice };
    const initializeRequest = (to: string): providers.TransactionRequest => ({
      gasLimit: PAIRED_INITIALIZE_GAS_LIMIT,
      ...overridesWithoutFees,
      to,
      data: contractFactory.interface.encodeFunctionData(
        initialize.fnSignature,
        initialize.args,
      ),
    });

    let contract: Contract;
    let deployTx: providers.TransactionResponse;
    let initializeTx: providers.TransactionResponse | undefined;
    let initializeError: unknown;

    const signsLocally =
      signer instanceof Wallet ||
      typeof (signer as { _signingKey?: unknown })._signingKey === 'function';
    if (signsLocally) {
      // A signer that holds its key: both transactions are numbered, priced
      // and signed before either is sent, the initialization at the
      // creation's nonce plus one, and then sent at the same moment, or one
      // right after the other on a Substrate chain, so that nothing of ours
      // runs between the two sends.
      assert(signer.provider, `No provider for ${metadata.name}'s signer`);
      const deployRequest = await signer.populateTransaction({
        ...contractFactory.getDeployTransaction(...params),
        ...overrides,
        gasLimit: deployGasLimit,
      });
      assert(deployRequest.nonce != null, 'Deploy transaction has no nonce');
      const nonce = BigNumber.from(deployRequest.nonce).toNumber();
      const address = utils.getContractAddress({
        from: await signer.getAddress(),
        nonce,
      });
      const signedDeploy = await signer.signTransaction(deployRequest);
      const signedInitialize = await signer.signTransaction({
        ...initializeRequest(address),
        ...feesOf(deployRequest),
        chainId: deployRequest.chainId,
        nonce: nonce + 1,
      });
      if (technicalStack === ChainTechnicalStack.PolkadotSubstrate) {
        // A Substrate node keeps a transaction whose nonce is ahead of its
        // account to itself until the one before it arrives, and only then
        // passes it on to the block authors: an initialization that reaches
        // the node before the creation is authored blocks later. The creation
        // is therefore with the node first, and the initialization, signed
        // already, follows it at once.
        deployTx = await signer.provider.sendTransaction(signedDeploy);
        try {
          initializeTx =
            await signer.provider.sendTransaction(signedInitialize);
        } catch (e) {
          initializeError = e;
        }
      } else {
        const [deploySent, initializeSent] = await Promise.allSettled([
          signer.provider.sendTransaction(signedDeploy),
          signer.provider.sendTransaction(signedInitialize),
        ]);
        if (deploySent.status === 'rejected') throw deploySent.reason;
        deployTx = deploySent.value;
        if (initializeSent.status === 'fulfilled') {
          initializeTx = initializeSent.value;
        } else {
          // A node that the initialization reached before the creation may
          // have refused it for its nonce: the creation is with the node now,
          // so the same signed transaction is sent once more.
          try {
            initializeTx =
              await signer.provider.sendTransaction(signedInitialize);
          } catch (e) {
            initializeError = e;
          }
        }
      }
      contract = contractFactory.attach(address);
      utils.defineReadOnly(contract, 'deployTransaction', deployTx);
    } else {
      // A signer whose transactions the node signs has them numbered by the
      // node as they arrive, the creation first. The initialization is sent
      // as a plain transaction: a call through the ethers contract object
      // would wait for the creation to be mined before sending.
      contract = await contractFactory.deploy(...params, {
        ...overrides,
        gasLimit: deployGasLimit,
      });
      deployTx = contract.deployTransaction;
      assert(deployTx, 'Deploy transaction missing');
      try {
        initializeTx = await signer.sendTransaction({
          ...initializeRequest(contract.address),
          ...feesOf(deployTx),
        });
      } catch (e) {
        initializeError = e;
      }
    }

    const deployReceipt = await this.handleTx(chainNameOrId, deployTx);
    let initializeReceipt: ContractReceipt | undefined;
    if (initializeTx) {
      try {
        initializeReceipt = await this.handleTx(chainNameOrId, initializeTx);
      } catch (e) {
        initializeError = e;
      }
    }

    if (!initializeReceipt) {
      // OpenZeppelin's Initializable keeps its version in the first storage
      // slot: 255 only when the constructor disabled the initializers, which
      // nobody's `initialize` can produce. Such a contract needs none.
      const initialized = BigNumber.from(
        await this.getProvider(chainNameOrId).getStorageAt(
          contract.address,
          '0x0',
        ),
      );
      if (initialized.eq(255)) {
        this.logger.debug(
          `Contract at ${contract.address} on ${metadata.name} has its initializers disabled by its constructor; not initialized`,
        );
        return contract as Awaited<ReturnType<F['deploy']>>;
      }
      throw new Error(
        `The contract at ${contract.address} on ${metadata.name} was created (${deployTx.hash}) but its ${initialize.fnSignature} ${initializeTx ? `(${initializeTx.hash}) ` : ''}was not sent or failed. Whoever initializes that contract owns it: it must not be used. Cause: ${initializeError}`,
      );
    }
    if (deployReceipt.blockNumber === initializeReceipt.blockNumber) {
      this.logger.debug(
        `Contract at ${contract.address} on ${metadata.name} created and initialized in block ${deployReceipt.blockNumber}`,
      );
    } else {
      this.logger.warn(
        `Contract at ${contract.address} on ${metadata.name} was created in block ${deployReceipt.blockNumber} and initialized by us in block ${initializeReceipt.blockNumber}, not the same block`,
      );
    }

    return contract as Awaited<ReturnType<F['deploy']>>;
  }

  /**
   * Wait for deploy tx to be confirmed
   * @throws if chain's metadata or signer has not been set or tx fails
   */
  async handleDeploy<F extends ZKSyncContractFactory | ContractFactory>(
    chainNameOrId: ChainNameOrId,
    factory: F,
    params: Parameters<F['deploy']>,
    artifact?: ZKSyncArtifact,
  ): Promise<Awaited<ReturnType<F['deploy']>>> {
    const overrides = this.getTransactionOverrides(chainNameOrId);
    const signer = this.getSigner(chainNameOrId);
    const metadata = this.getChainMetadata(chainNameOrId);
    const { protocol, technicalStack, contractsVariant } = metadata;

    let contract: Contract;
    let estimatedGas: BigNumber;

    // estimate gas for deploy
    // deploy with buffer on gas limit
    if (technicalStack === ChainTechnicalStack.ZkSync) {
      if (!artifact) throw new Error(`No ZkSync contract artifact provided!`);

      const { ZKSyncDeployer } = await import('../zksync/ZKSyncDeployer.js');
      const deployer = new ZKSyncDeployer(signer as ZKSyncWallet);
      estimatedGas = await deployer.estimateDeployGas(artifact, params);
      contract = await deployer.deploy(artifact, params, {
        gasLimit: addBufferToGasLimit(estimatedGas),
        ...overrides,
      });
      // no need to `handleTx` for zkSync as the zksync deployer itself
      // will wait for the deploy tx to be confirmed before returning
    } else {
      let resolved = factory;
      if (protocol === ProtocolType.Tron) {
        resolved = await this.resolveTronFactory(factory);
      } else if (contractsVariant === 'paris') {
        resolved = await this.resolveParisFactory(factory);
      }
      const contractFactory = resolved.connect(signer);

      const deployTx = contractFactory.getDeployTransaction(...params);
      const rawOverrides =
        this.getChainMetadata(chainNameOrId)?.transactionOverrides ?? {};
      let deployGasLimit: BigNumber;
      try {
        deployGasLimit = addBufferToGasLimit(
          await signer.estimateGas(deployTx),
        );
      } catch (e) {
        // Some chains have broken eth_estimateGas (e.g. ignoring `from`).
        // Fall back to a deployment-specific override, then the general override.
        const fallback =
          rawOverrides.deploymentGasLimitFallback ?? overrides.gasLimit;
        if (fallback != null) {
          deployGasLimit = BigNumber.from(fallback);
        } else {
          throw e;
        }
      }
      estimatedGas = deployGasLimit;
      contract = await contractFactory.deploy(...params, {
        ...overrides,
        gasLimit: deployGasLimit,
      });
      // manually wait for deploy tx to be confirmed
      assert(contract.deployTransaction, 'Deploy transaction missing');
      await this.handleTx(chainNameOrId, contract.deployTransaction);
    }

    this.logger.trace(
      `Contract deployed at ${contract.address} on ${chainNameOrId}:`,
      { transaction: contract.deployTransaction },
    );

    // return deployed contract
    return contract as Awaited<ReturnType<F['deploy']>>;
  }

  /**
   * Resolve a core typechain factory to its Tron-compiled equivalent
   * wrapped with TronContractFactory for deployment.
   *
   * @humanode-hyperlane/tron-sdk exports typechain factories with class names identical to
   * @humanode-hyperlane/core (e.g. Mailbox__factory), generated from the same Solidity source.
   * They share the same ABIs and deploy signatures, differing only in TVM bytecode.
   *
   * Looks up the tron factory by factory.constructor.name and wraps it
   * with TronContractFactory to handle Tron's deployment flow.
   * @throws if no matching Tron factory is found
   */
  /**
   * The factory of the Paris build of a contract, for chains whose EVM lacks the
   * Cancun opcodes the default build uses (chain metadata `contractsVariant`).
   * Same ABI, bytecode compiled for the `paris` EVM.
   */
  async resolveParisFactory<F extends ContractFactory>(factory: F): Promise<F> {
    const paris = await import('@humanode-hyperlane/core/paris/typechain');
    const ParisFactory = (paris as Record<string, any>)[
      factory.constructor.name
    ];
    if (!ParisFactory) {
      throw new Error(
        `No Paris-compiled factory found for ${factory.constructor.name}`,
      );
    }
    return new ParisFactory() as F;
  }

  async resolveTronFactory<F extends ContractFactory>(factory: F): Promise<F> {
    const TronSdk = await import('@humanode-hyperlane/tron-sdk');
    const TronFactory = (TronSdk as Record<string, any>)[
      factory.constructor.name
    ];
    if (!TronFactory) {
      throw new Error(
        `No Tron-compiled factory found for ${factory.constructor.name}`,
      );
    }
    return new TronSdk.TronContractFactory(new TronFactory()) as unknown as F;
  }

  /**
   * Wait for given tx to be confirmed
   * @param options - Optional configuration including waitConfirmations and timeoutMs
   * @throws if chain's metadata or signer has not been set, tx fails, block tag unsupported, or timeout exceeded
   */
  async handleTx(
    chainNameOrId: ChainNameOrId,
    tx: ContractTransaction | Promise<ContractTransaction>,
    options?: SendTransactionOptions,
  ): Promise<ContractReceipt> {
    const response = await tx;
    const txUrl = this.tryGetExplorerTxUrl(chainNameOrId, response);

    const metadata = this.getChainMetadata(chainNameOrId);
    // Use provided waitConfirmations, or fall back to chain metadata confirmations
    const confirmations =
      options?.waitConfirmations ?? metadata.blocks?.confirmations ?? 1;

    const estimateBlockTime = metadata.blocks?.estimateBlockTime;
    const minTimeout =
      this.options.minConfirmationTimeoutMs ??
      DEFAULT_MIN_CONFIRMATION_TIMEOUT_MS;
    const dynamicTimeout =
      typeof confirmations === 'number' && estimateBlockTime
        ? Math.max(confirmations * estimateBlockTime * 1000 * 2, minTimeout)
        : DEFAULT_CONFIRMATION_TIMEOUT_MS;
    const timeoutMs = options?.timeoutMs ?? dynamicTimeout;

    // Handle string block tags (e.g., "finalized", "safe")
    if (typeof confirmations === 'string') {
      this.logger.info(
        `Pending ${txUrl || response.hash} (waiting for ${confirmations} block)`,
      );
      return this.waitForBlockTag(
        chainNameOrId,
        response,
        confirmations,
        timeoutMs,
      );
    }

    if (confirmations === 0) {
      return waitForInitialReceipt(
        response,
        this.getProvider(chainNameOrId),
        timeoutMs,
      );
    }

    // Handle numeric confirmations
    this.logger.info(
      `Pending ${txUrl || response.hash} (waiting ${confirmations} blocks for confirmation)`,
    );
    const receipt = await timeout(
      response.wait(confirmations),
      timeoutMs,
      `Timeout (${timeoutMs}ms) waiting for ${confirmations} block confirmations for tx ${response.hash}`,
    );

    assert(receipt, `Transaction ${response.hash} was not included`);
    return receipt;
  }

  /**
   * Wait for a transaction to be included in a block with the given tag (e.g., "finalized", "safe").
   * Polls until the tagged block number >= transaction block number.
   * @param timeoutMs - Timeout in ms (default: 300000 = 5 min)
   * @throws if block tag is unsupported by the RPC provider or timeout exceeded
   * @internal - Prefer using handleTx with waitConfirmations parameter.
   */
  async waitForBlockTag(
    chainNameOrId: ChainNameOrId,
    response: ContractTransaction,
    blockTag: EthJsonRpcBlockParameterTag,
    timeoutMs = DEFAULT_CONFIRMATION_TIMEOUT_MS,
  ): Promise<ContractReceipt> {
    const provider = this.getProvider(chainNameOrId);
    const receipt = await response.wait(1); // Wait for initial inclusion
    assert(receipt, `Transaction ${response.hash} was not included`);
    assert(
      typeof receipt.blockNumber === 'number',
      `Receipt missing block number for tx ${response.hash}`,
    );
    const txBlock = receipt.blockNumber;

    // Check if block tag is supported on first call
    const initialTaggedBlock = await provider.getBlock(blockTag);
    if (initialTaggedBlock === null) {
      throw new Error(
        `Block tag "${blockTag}" not supported by RPC provider for chain ${chainNameOrId}`,
      );
    }

    // Check if already confirmed
    if (initialTaggedBlock.number >= txBlock) {
      this.logger.info(
        `Transaction ${response.hash} confirmed at ${blockTag} block ${initialTaggedBlock.number}`,
      );
      // Re-fetch receipt to get canonical block info after potential reorgs
      const finalReceipt = await provider.getTransactionReceipt(response.hash);
      if (!finalReceipt) {
        throw new Error(
          `Transaction ${response.hash} not found after ${blockTag} confirmation - may have been reorged out`,
        );
      }
      return finalReceipt;
    }

    const POLL_INTERVAL_MS = 2000;
    const startTime = Date.now();

    while (Date.now() - startTime < timeoutMs) {
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
      const taggedBlock = await provider.getBlock(blockTag);
      if (taggedBlock && taggedBlock.number >= txBlock) {
        this.logger.info(
          `Transaction ${response.hash} confirmed at ${blockTag} block ${taggedBlock.number}`,
        );
        // Re-fetch receipt to get canonical block info after potential reorgs
        const finalReceipt = await provider.getTransactionReceipt(
          response.hash,
        );
        if (!finalReceipt) {
          throw new Error(
            `Transaction ${response.hash} not found after ${blockTag} confirmation - may have been reorged out`,
          );
        }
        return finalReceipt;
      }
    }

    throw new Error(
      `Timeout (${timeoutMs}ms) waiting for ${blockTag} block for tx ${response.hash}`,
    );
  }

  /**
   * Populate a transaction's fields using signer address and overrides
   * @throws if chain's metadata has not been set or tx fails
   */
  async prepareTx(
    chainNameOrId: ChainNameOrId,
    tx: PopulatedTransaction,
    from?: string,
  ): Promise<providers.TransactionRequest> {
    const txFrom = from ?? (await this.getSignerAddress(chainNameOrId));
    const overrides = this.getTransactionOverrides(chainNameOrId);
    return {
      ...tx,
      from: txFrom,
      ...overrides,
    };
  }

  /**
   * Estimate gas for given tx
   * @throws if chain's metadata has not been set or tx fails
   */
  async estimateGas(
    chainNameOrId: ChainNameOrId,
    tx: PopulatedTransaction,
    from?: string,
  ): Promise<BigNumber> {
    const txReq = {
      ...(await this.prepareTx(chainNameOrId, tx, from)),
      // Reset any tx request params that may have an unintended effect on gas estimation
      gasLimit: undefined,
      gasPrice: undefined,
      maxPriorityFeePerGas: undefined,
      maxFeePerGas: undefined,
    };
    const provider = this.getProvider(chainNameOrId);
    return provider.estimateGas(txReq);
  }

  /**
   * Send a transaction and wait for confirmation
   * @param options - Optional configuration including waitConfirmations
   * @throws if chain's metadata or signer has not been set or tx fails
   */
  async sendTransaction(
    chainNameOrId: ChainNameOrId,
    txProm: AnnotatedEV5Transaction | Promise<AnnotatedEV5Transaction>,
    options?: SendTransactionOptions,
  ): Promise<ContractReceipt> {
    if (options?.onSubmissionAttempt || options?.onSubmitted) {
      const submission = new TransactionSubmission(options);
      return submission.run(async () => {
        const { annotation, ...tx } = await txProm;
        if (annotation) this.logger.info(annotation);
        const txReq = await this.prepareTx(chainNameOrId, tx);
        const signer = this.getSigner(chainNameOrId);
        const response = await submitEvmLikeTransaction(signer, txReq, options);
        // Tron owns its broadcast boundary; retain identity if confirmation fails.
        try {
          return await this.handleTx(chainNameOrId, response, options);
        } catch (error) {
          throw new TransactionSubmissionError(
            error,
            'submitted',
            response.hash,
          );
        }
      });
    }
    const { annotation, ...tx } = await txProm;
    if (annotation) {
      this.logger.info(annotation);
    }
    const txReq = await this.prepareTx(chainNameOrId, tx);
    const signer = this.getSigner(chainNameOrId);
    const response = await signer.sendTransaction(txReq);
    this.logger.info(`Sent tx ${response.hash}`);
    return this.handleTx(chainNameOrId, response, options);
  }

  /**
   * Creates a MultiProvider using the given signer for all test networks
   */
  static createTestMultiProvider(
    params: {
      signer?: Signer;
      provider?: Provider;
    } = {},
    chains: ChainName[] = testChains,
  ): MultiProvider {
    const { signer, provider } = params;
    const mp = new MultiProvider(testChainMetadata);
    if (signer) {
      mp.setSharedSigner(signer);
    }
    const _provider = provider || signer?.provider;
    if (_provider) {
      const providerMap: ChainMap<Provider> = {};
      chains.forEach((t) => (providerMap[t] = _provider));
      mp.setProviders(providerMap);
    }
    return mp;
  }
}
