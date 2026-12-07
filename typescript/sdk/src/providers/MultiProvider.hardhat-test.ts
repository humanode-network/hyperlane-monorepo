import { expect } from 'chai';
import { Signer, constants } from 'ethers';
import hre from 'hardhat';

import {
  ERC20Test__factory,
  HypERC20__factory,
  HypXERC20__factory,
  Mailbox__factory,
} from '@humanode-hyperlane/core';

import { TestChainName } from '../consts/testChains.js';
import { ChainTechnicalStack } from '../metadata/chainMetadataTypes.js';

import { MultiProvider } from './MultiProvider.js';

const INITIALIZE =
  'initialize(uint256,string,string,address,address,address)' as const;

describe('MultiProvider.handleDeployAndInitialize', () => {
  let signer: Signer;
  let outsider: Signer;
  let owner: string;
  let mailbox: string;
  let multiProvider: MultiProvider;

  const send = (method: string, params: unknown[] = []) =>
    hre.network.provider.send(method, params);

  const pendingTransactions = async () =>
    (await send('eth_getBlockByNumber', ['pending', true])).transactions as {
      from: string;
      to: string | null;
      nonce: string;
      gasPrice?: string;
      maxFeePerGas: string;
      maxPriorityFeePerGas: string;
    }[];

  const waitForPending = async (count: number) => {
    for (let i = 0; i < 200; i++) {
      if ((await pendingTransactions()).length >= count) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`${count} pending transactions never showed up`);
  };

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
    owner,
  ];

  before(async () => {
    [signer, outsider] = await hre.ethers.getSigners();
    owner = await signer.getAddress();
    multiProvider = MultiProvider.createTestMultiProvider({ signer });
    const deployed = await new Mailbox__factory(signer).deploy(31337);
    await deployed.deployed();
    mailbox = deployed.address;
  });

  afterEach(async () => {
    await send('evm_setAutomine', [true]);
  });

  it('sends the creation and the initialization together, into one block', async () => {
    await send('evm_setAutomine', [false]);

    const deploying = multiProvider.handleDeployAndInitialize(
      TestChainName.test1,
      new HypERC20__factory(signer),
      constructorArgs(),
      { fnSignature: INITIALIZE, args: initializeArgs() },
    );
    await waitForPending(2);

    // Both wait in the pool before either is mined: the creation, then the
    // initialization at the next nonce and the same fees.
    const [creation, initialization] = await pendingTransactions();
    expect(creation.to).to.equal(null);
    expect(initialization.from).to.equal(creation.from);
    expect(Number(initialization.nonce)).to.equal(Number(creation.nonce) + 1);
    expect(initialization.maxFeePerGas).to.equal(creation.maxFeePerGas);
    expect(initialization.maxPriorityFeePerGas).to.equal(
      creation.maxPriorityFeePerGas,
    );

    await send('evm_mine');
    const contract = await deploying;

    expect(initialization.to?.toLowerCase()).to.equal(
      contract.address.toLowerCase(),
    );
    const block = await hre.ethers.provider.getBlock('latest');
    expect(block.transactions.length).to.equal(2);
    expect(block.transactions[0]).to.equal(contract.deployTransaction.hash);
    expect(await contract.owner()).to.equal(owner);
    expect(await contract.symbol()).to.equal('TEST');
  });

  it('signs both before sending either for a signer holding its key', async () => {
    // A wallet with its own key, where the other tests' signer has the node
    // sign for it.
    const wallet = hre.ethers.Wallet.createRandom().connect(
      hre.ethers.provider,
    );
    await (
      await signer.sendTransaction({
        to: wallet.address,
        value: hre.ethers.utils.parseEther('10'),
      })
    ).wait();
    const walletProvider = MultiProvider.createTestMultiProvider({
      signer: wallet,
    });
    await send('evm_setAutomine', [false]);

    const deploying = walletProvider.handleDeployAndInitialize(
      TestChainName.test1,
      new HypERC20__factory(wallet),
      constructorArgs(),
      { fnSignature: INITIALIZE, args: initializeArgs() },
    );
    await waitForPending(2);
    const [creation, initialization] = await pendingTransactions();
    expect(creation.from.toLowerCase()).to.equal(wallet.address.toLowerCase());
    expect(Number(creation.nonce)).to.equal(0);
    expect(Number(initialization.nonce)).to.equal(1);

    await send('evm_mine');
    const contract = await deploying;
    const block = await hre.ethers.provider.getBlock('latest');
    expect(block.transactions.length).to.equal(2);
    expect(block.transactions[0]).to.equal(contract.deployTransaction.hash);
    expect(initialization.to?.toLowerCase()).to.equal(
      contract.address.toLowerCase(),
    );
    expect(await contract.owner()).to.equal(owner);
  });

  it('hands the creation to a Substrate node before the initialization', async () => {
    // A provider of the test's own, whose sends can be watched.
    const provider = new hre.ethers.providers.Web3Provider(
      hre.network.provider as any,
    );
    const wallet = hre.ethers.Wallet.createRandom().connect(provider);
    await (
      await signer.sendTransaction({
        to: wallet.address,
        value: hre.ethers.utils.parseEther('10'),
      })
    ).wait();
    const substrate = MultiProvider.createTestMultiProvider({
      signer: wallet,
    });
    substrate.metadata[TestChainName.test1] = {
      ...substrate.metadata[TestChainName.test1],
      technicalStack: ChainTechnicalStack.PolkadotSubstrate,
    };
    // The order the node is sent the two in.
    const sent: string[] = [];
    const sendTransaction = provider.sendTransaction.bind(provider);
    provider.sendTransaction = async (signed) => {
      const hash = hre.ethers.utils.keccak256(await signed);
      const response = await sendTransaction(signed);
      sent.push(hash);
      return response;
    };
    await send('evm_setAutomine', [false]);
    try {
      const deploying = substrate.handleDeployAndInitialize(
        TestChainName.test1,
        new HypERC20__factory(wallet),
        constructorArgs(),
        { fnSignature: INITIALIZE, args: initializeArgs() },
      );
      await waitForPending(2);
      await send('evm_mine');
      const contract = await deploying;
      // The node had accepted the creation before the initialization was
      // sent, and both are in one block.
      expect(sent[0]).to.equal(contract.deployTransaction.hash);
      const block = await hre.ethers.provider.getBlock('latest');
      expect(block.transactions).to.deep.equal(sent);
      expect(await contract.owner()).to.equal(owner);
    } finally {
      provider.sendTransaction = sendTransaction;
    }
  });

  it("gives the initialization the creation's fees on a chain with a gas price override", async () => {
    // A chain whose metadata fixes a legacy gas price, as Humanode's does:
    // the initialization takes the creation's fees, in the creation's
    // transaction type, and not the override beside them.
    const gasPrice = hre.ethers.utils.parseUnits('100', 'gwei');
    for (const local of [false, true]) {
      const from = local
        ? hre.ethers.Wallet.createRandom().connect(hre.ethers.provider)
        : signer;
      if (local) {
        await (
          await signer.sendTransaction({
            to: await from.getAddress(),
            value: hre.ethers.utils.parseEther('10'),
          })
        ).wait();
      }
      const overridden = MultiProvider.createTestMultiProvider({
        signer: from,
      });
      overridden.metadata[TestChainName.test1] = {
        ...overridden.metadata[TestChainName.test1],
        transactionOverrides: { gasPrice: gasPrice.toString() },
      };
      await send('evm_setAutomine', [false]);
      const deploying = overridden.handleDeployAndInitialize(
        TestChainName.test1,
        new HypERC20__factory(from),
        constructorArgs(),
        { fnSignature: INITIALIZE, args: initializeArgs() },
      );
      await waitForPending(2);
      const [creation, initialization] = await pendingTransactions();
      // The node signs a legacy transaction for its own account; a wallet
      // signs a type 2 one with both fees at the gas price.
      const fee = (tx: { gasPrice?: string; maxFeePerGas?: string }) =>
        hre.ethers.BigNumber.from(tx.maxFeePerGas ?? tx.gasPrice);
      expect(fee(creation).eq(gasPrice)).to.be.true;
      expect(fee(initialization).eq(gasPrice)).to.be.true;
      expect(initialization.maxPriorityFeePerGas).to.equal(
        creation.maxPriorityFeePerGas,
      );
      await send('evm_mine');
      const contract = await deploying;
      expect(await contract.owner()).to.equal(owner);
      await send('evm_setAutomine', [true]);
    }
  });

  it('leaves no room for an outsider who pays more in the same block', async () => {
    await send('evm_setAutomine', [false]);

    const factory = new HypERC20__factory(signer);
    const deploying = multiProvider.handleDeployAndInitialize(
      TestChainName.test1,
      factory,
      constructorArgs(),
      { fnSignature: INITIALIZE, args: initializeArgs() },
    );
    await waitForPending(2);
    const [creation, initialization] = await pendingTransactions();

    // The outsider sees both pending, and bids ten times their fee to
    // initialize the contract as its own.
    const outsiderAddress = await outsider.getAddress();
    await outsider.sendTransaction({
      to: initialization.to!,
      data: factory.interface.encodeFunctionData(INITIALIZE, [
        0,
        'Stolen',
        'STOLEN',
        constants.AddressZero,
        constants.AddressZero,
        outsiderAddress,
      ]),
      gasLimit: 1_500_000,
      maxFeePerGas: hre.ethers.BigNumber.from(creation.maxFeePerGas).mul(10),
      maxPriorityFeePerGas: hre.ethers.BigNumber.from(
        creation.maxPriorityFeePerGas,
      )
        .mul(10)
        .add(1),
    });
    await waitForPending(3);

    await send('evm_mine');
    const contract = await deploying;

    const block = await hre.ethers.provider.getBlock('latest');
    expect(block.transactions.length).to.equal(3);
    expect(await contract.owner()).to.equal(owner);
    expect(await contract.symbol()).to.equal('TEST');
  });

  it('accepts a contract whose constructor disabled its initializers', async () => {
    const xerc20 = await new ERC20Test__factory(signer).deploy('x', 'X', 0, 18);
    await xerc20.deployed();
    const contract = await multiProvider.handleDeployAndInitialize(
      TestChainName.test1,
      new HypXERC20__factory(signer),
      [xerc20.address, 1, 1, mailbox],
      {
        fnSignature: 'initialize(address,address,address)',
        args: [constants.AddressZero, constants.AddressZero, owner],
      },
    );
    expect(
      hre.ethers.BigNumber.from(
        await hre.ethers.provider.getStorageAt(contract.address, '0x0'),
      ).toNumber(),
    ).to.equal(255);
  });

  it('refuses a contract whose initialization failed', async () => {
    // An initialization that reverts, as it does when someone else has
    // initialized the contract first: here, a hook that is not a contract.
    let error: Error | undefined;
    try {
      await multiProvider.handleDeployAndInitialize(
        TestChainName.test1,
        new HypERC20__factory(signer),
        constructorArgs(),
        { fnSignature: INITIALIZE, args: initializeArgs(owner) },
      );
    } catch (e) {
      error = e as Error;
    }
    expect(error?.message).to.include('must not be used');
  });
});
