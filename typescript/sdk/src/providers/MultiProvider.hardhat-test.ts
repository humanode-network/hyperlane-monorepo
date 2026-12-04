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

  it('numbers the initialization after the creation for a signer holding its key', async () => {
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
    expect(await contract.owner()).to.equal(owner);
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
