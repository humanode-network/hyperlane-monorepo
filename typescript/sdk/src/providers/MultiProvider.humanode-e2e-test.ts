import { ChildProcess, spawn } from 'child_process';

import { expect } from 'chai';
import { Wallet, constants, providers, utils } from 'ethers';

import {
  ERC20Test__factory,
  HypERC20__factory,
  HypXERC20__factory,
  Mailbox__factory,
} from '@humanode-hyperlane/core';
import { ProtocolType } from '@humanode-hyperlane/utils';

import {
  ChainMetadata,
  ChainTechnicalStack,
} from '../metadata/chainMetadataTypes.js';

import { MultiProvider } from './MultiProvider.js';

// Runs against a Humanode peer's development chain, not a simulator: the
// peer at HUMANODE_PEER_PATH is started with `--dev --tmp`, or the chain at
// HUMANODE_PEER_RPC_URL is used when one is already running.

const CHAIN = 'humanodedev';
const RPC_PORT = 19944;
// The development chain's funded accounts, public in Humanode's repository.
const DEV_MNEMONIC =
  'bottom drive obey lake curtain smoke basket hold race lonely fit walk';
const DEV_ACCOUNT_PATH = "m/44'/60'/0'/0";
// The gas price our registry's metadata fixes for Humanode.
const HUMANODE_GAS_PRICE = '715000000000000';

const INITIALIZE =
  'initialize(uint256,string,string,address,address,address)' as const;

describe('MultiProvider.handleDeployAndInitialize on a Humanode peer', function () {
  this.timeout(300_000);

  let peer: ChildProcess | undefined;
  let provider: providers.JsonRpcProvider;
  let deployer: Wallet;
  let outsider: Wallet;
  let mailbox: string;
  let multiProvider: MultiProvider;

  const constructorArgs = (): Parameters<HypERC20__factory['deploy']> => [
    18,
    1,
    1,
    mailbox,
  ];
  const initializeArgs = (hook: string = constants.AddressZero) => [
    0,
    'Test Token',
    'TEST',
    hook,
    constants.AddressZero,
    deployer.address,
  ];

  before(async () => {
    let rpcUrl = process.env.HUMANODE_PEER_RPC_URL;
    if (!rpcUrl) {
      const peerPath = process.env.HUMANODE_PEER_PATH;
      if (!peerPath) {
        throw new Error(
          'Set HUMANODE_PEER_PATH to a humanode-peer binary, or HUMANODE_PEER_RPC_URL to a running development chain',
        );
      }
      peer = spawn(peerPath, ['--dev', '--tmp', `--rpc-port=${RPC_PORT}`], {
        stdio: 'ignore',
      });
      rpcUrl = `http://127.0.0.1:${RPC_PORT}`;
    }
    provider = new providers.JsonRpcProvider(rpcUrl);
    // The peer answers once it has booted; the first block follows.
    for (let attempt = 0; ; attempt++) {
      try {
        if ((await provider.getBlockNumber()) >= 1) break;
      } catch (e) {
        if (attempt > 120) throw e;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }

    const { chainId } = await provider.getNetwork();
    const account = (index: number) =>
      Wallet.fromMnemonic(DEV_MNEMONIC, `${DEV_ACCOUNT_PATH}/${index}`).connect(
        provider,
      );
    deployer = account(0);
    outsider = account(1);

    const metadata: ChainMetadata = {
      name: CHAIN,
      chainId,
      domainId: chainId,
      protocol: ProtocolType.Ethereum,
      rpcUrls: [{ http: rpcUrl }],
      blocks: { confirmations: 1, estimateBlockTime: 6 },
      // Humanode's EVM is before Cancun: the contracts built for Paris.
      contractsVariant: 'paris',
      technicalStack: ChainTechnicalStack.PolkadotSubstrate,
      transactionOverrides: { gasPrice: HUMANODE_GAS_PRICE },
    };
    multiProvider = new MultiProvider(
      { [CHAIN]: metadata },
      { providers: { [CHAIN]: provider }, signers: { [CHAIN]: deployer } },
    );

    mailbox = (
      await multiProvider.handleDeploy(CHAIN, new Mailbox__factory(deployer), [
        chainId,
      ])
    ).address;
  });

  after(() => {
    peer?.kill('SIGKILL');
  });

  // The block of a transaction and its place there.
  const placeOf = async (hash: string) => {
    const receipt = await provider.getTransactionReceipt(hash);
    return { block: receipt.blockNumber, index: receipt.transactionIndex };
  };

  // The initialize transaction of a contract: the deployer's transaction to
  // it, in the creation's block or after.
  const initializationOf = async (address: string, fromBlock: number) => {
    const latest = await provider.getBlockNumber();
    for (let number = fromBlock; number <= latest; number++) {
      const block = await provider.getBlockWithTransactions(number);
      const found = block.transactions.find(
        (tx) =>
          tx.to?.toLowerCase() === address.toLowerCase() &&
          tx.from === deployer.address,
      );
      if (found) return found;
    }
    throw new Error(`No initialization of ${address} since block ${fromBlock}`);
  };

  it('creates and initializes in one block, one right after the other', async () => {
    const contract = await multiProvider.handleDeployAndInitialize(
      CHAIN,
      new HypERC20__factory(deployer),
      constructorArgs(),
      { fnSignature: INITIALIZE, args: initializeArgs() },
    );

    const creation = await placeOf(contract.deployTransaction.hash);
    const initializeTx = await initializationOf(
      contract.address,
      creation.block,
    );
    const initialization = await placeOf(initializeTx.hash);
    expect(initialization.block).to.equal(creation.block);
    expect(initialization.index).to.equal(creation.index + 1);
    expect(initializeTx.nonce).to.equal(contract.deployTransaction.nonce + 1);
    // Both at the chain's gas price, the override of the metadata.
    for (const tx of [contract.deployTransaction, initializeTx]) {
      expect((tx.maxFeePerGas ?? tx.gasPrice)?.toString()).to.equal(
        HUMANODE_GAS_PRICE,
      );
    }
    expect(await contract.owner()).to.equal(deployer.address);
    expect(await contract.symbol()).to.equal('TEST');
  });

  it('leaves no room for an outsider who pays more at the same moment', async () => {
    // The outsider knows the address beforehand and sends its own
    // initialization as the deployment starts, at twice the fees.
    const address = utils.getContractAddress({
      from: deployer.address,
      nonce: await deployer.getTransactionCount(),
    });
    const factory = new HypERC20__factory(deployer);
    const [contract, stolen] = await Promise.all([
      multiProvider.handleDeployAndInitialize(
        CHAIN,
        factory,
        constructorArgs(),
        { fnSignature: INITIALIZE, args: initializeArgs() },
      ),
      outsider.sendTransaction({
        to: address,
        data: factory.interface.encodeFunctionData(INITIALIZE, [
          0,
          'Stolen',
          'STOLEN',
          constants.AddressZero,
          constants.AddressZero,
          outsider.address,
        ]),
        gasLimit: 1_500_000,
        maxFeePerGas: utils.parseUnits(HUMANODE_GAS_PRICE, 'wei').mul(2),
        maxPriorityFeePerGas: utils
          .parseUnits(HUMANODE_GAS_PRICE, 'wei')
          .mul(2),
      }),
    ]);
    await stolen.wait().catch(() => undefined);

    expect(contract.address).to.equal(address);
    expect(await contract.owner()).to.equal(deployer.address);
    expect(await contract.symbol()).to.equal('TEST');
  });

  it('accepts a contract whose constructor disabled its initializers', async () => {
    const xerc20 = await multiProvider.handleDeploy(
      CHAIN,
      new ERC20Test__factory(deployer),
      ['x', 'X', 0, 18],
    );
    const contract = await multiProvider.handleDeployAndInitialize(
      CHAIN,
      new HypXERC20__factory(deployer),
      [xerc20.address, 1, 1, mailbox],
      {
        fnSignature: 'initialize(address,address,address)',
        args: [constants.AddressZero, constants.AddressZero, deployer.address],
      },
    );
    expect(
      Number(await provider.getStorageAt(contract.address, '0x0')),
    ).to.equal(255);
  });

  it('refuses a contract whose initialization failed', async () => {
    // An initialization that reverts, as it does when someone else has
    // initialized the contract first: here, a hook that is not a contract.
    let error: Error | undefined;
    try {
      await multiProvider.handleDeployAndInitialize(
        CHAIN,
        new HypERC20__factory(deployer),
        constructorArgs(),
        {
          fnSignature: INITIALIZE,
          args: initializeArgs(deployer.address),
        },
      );
    } catch (e) {
      error = e as Error;
    }
    expect(error?.message).to.include('must not be used');
  });
});
