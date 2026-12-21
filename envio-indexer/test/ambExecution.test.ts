import { expect } from "chai";
import { TestHelpers } from "generated";
import { CHAIN, TransactionStatusEnum } from "../src/const";

const { MockDb, AMBForeign, AMBHome, OmniBridgeForeignMediator, OmniBridgeHomeMediator } = TestHelpers;
type MockDb = ReturnType<typeof MockDb.createMockDb>;

const MESSAGE_ID = "0x00050000a7823d6f1e31569f51861e345b30c6bebf70ebe70000000000027b1f";
const TOKEN = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const AMOUNT = 1_000_000n;
const SENDER = "0x1111111111111111111111111111111111111111";
const RECIPIENT = "0x2222222222222222222222222222222222222222";
const CLAIMER = "0x3333333333333333333333333333333333333333";
// Seeded in src/seed/validators.json as an AMB validator.
const AMB_VALIDATOR = "0x105cd22ed3d089bf5589c59b452f9de0796ca52d";

const BRIDGE_TX = `0x${"a".repeat(64)}`;
const CLAIM_TX = `0x${"b".repeat(64)}`;
const BRIDGED_AT = 1_740_000_000;
const CLAIMED_AT = 1_766_150_000;

const onChain = (chainId: number, timestamp: number, hash: string, from: string, logIndex: number) => ({
  chainId,
  logIndex,
  block: { number: timestamp, timestamp },
  transaction: { hash, from },
});

/** The mediator's TokensBridged, emitted in the execution transaction before the AMB event. */
const tokensBridgedOnEthereum = (mockDb: MockDb) =>
  OmniBridgeForeignMediator.TokensBridged.processEvent({
    event: OmniBridgeForeignMediator.TokensBridged.createMockEvent({
      token: TOKEN,
      recipient: RECIPIENT,
      value: AMOUNT,
      messageId: MESSAGE_ID,
      mockEventData: onChain(CHAIN.FOREIGN.ID, CLAIMED_AT, CLAIM_TX, CLAIMER, 0),
    }),
    mockDb,
  });

const relayedMessage = (mockDb: MockDb, from = CLAIMER) =>
  AMBForeign.RelayedMessage.processEvent({
    event: AMBForeign.RelayedMessage.createMockEvent({
      sender: SENDER,
      executor: RECIPIENT,
      messageId: MESSAGE_ID,
      status: true,
      mockEventData: onChain(CHAIN.FOREIGN.ID, CLAIMED_AT, CLAIM_TX, from, 1),
    }),
    mockDb,
  });

describe("AMB Gnosis -> Ethereum claim (RelayedMessage)", () => {
  it("does not list the claim of a message bridged before the start block as a new transfer", async () => {
    let mockDb = MockDb.createMockDb();
    mockDb = await tokensBridgedOnEthereum(mockDb);
    mockDb = await relayedMessage(mockDb);

    expect(mockDb.entities.Transaction.get(MESSAGE_ID)).to.equal(undefined);
    expect(mockDb.entities.TransactionExecution.getAll()).to.deep.equal([]);
  });

  it("still records validator activity for such a claim", async () => {
    let mockDb = MockDb.createMockDb();
    mockDb = await tokensBridgedOnEthereum(mockDb);
    mockDb = await relayedMessage(mockDb, AMB_VALIDATOR);

    expect(mockDb.entities.Transaction.get(MESSAGE_ID)).to.equal(undefined);
    expect(mockDb.entities.Validator.get(`${AMB_VALIDATOR}-AMB`)?.lastActivity).to.equal(BigInt(CLAIMED_AT));
  });

  it("completes a transfer bridged since the start block, keeping its initiation hash and date", async () => {
    let mockDb = MockDb.createMockDb();
    mockDb = await OmniBridgeHomeMediator.TokensBridgingInitiated.processEvent({
      event: OmniBridgeHomeMediator.TokensBridgingInitiated.createMockEvent({
        token: TOKEN,
        sender: SENDER,
        value: AMOUNT,
        messageId: MESSAGE_ID,
        mockEventData: onChain(CHAIN.HOME.ID, BRIDGED_AT, BRIDGE_TX, SENDER, 0),
      }),
      mockDb,
    });
    // The mediator event carries no transaction hash: set it as AMB UserRequestForSignature would.
    mockDb = mockDb.entities.Transaction.set({
      ...mockDb.entities.Transaction.get(MESSAGE_ID)!,
      transactionHash: BRIDGE_TX,
    });
    mockDb = await tokensBridgedOnEthereum(mockDb);
    mockDb = await relayedMessage(mockDb);

    const tx = mockDb.entities.Transaction.get(MESSAGE_ID);
    expect(tx?.transactionStatus).to.equal(TransactionStatusEnum.COMPLETED);
    expect(tx?.transactionHash).to.equal(BRIDGE_TX);
    expect(tx?.timestamp).to.equal(BigInt(BRIDGED_AT));
    expect(tx?.initiator).to.equal(SENDER);
    expect(tx?.receiver).to.equal(RECIPIENT);

    const execution = mockDb.entities.TransactionExecution.get(tx!.execution_id!);
    expect(execution?.transactionHash).to.equal(CLAIM_TX);
    expect(execution?.timestamp).to.equal(BigInt(CLAIMED_AT));
    expect(execution?.executorAddress).to.equal(CLAIMER);
  });
});

describe("AMB Ethereum -> Gnosis execution (AffirmationCompleted)", () => {
  it("does not list the execution of a message bridged before the start block as a new transfer", async () => {
    let mockDb = MockDb.createMockDb();
    mockDb = await OmniBridgeHomeMediator.TokensBridged.processEvent({
      event: OmniBridgeHomeMediator.TokensBridged.createMockEvent({
        token: TOKEN,
        recipient: RECIPIENT,
        value: AMOUNT,
        messageId: MESSAGE_ID,
        mockEventData: onChain(CHAIN.HOME.ID, CLAIMED_AT, CLAIM_TX, AMB_VALIDATOR, 0),
      }),
      mockDb,
    });
    mockDb = await AMBHome.AffirmationCompleted.processEvent({
      event: AMBHome.AffirmationCompleted.createMockEvent({
        sender: SENDER,
        executor: RECIPIENT,
        messageId: MESSAGE_ID,
        status: true,
        mockEventData: onChain(CHAIN.HOME.ID, CLAIMED_AT, CLAIM_TX, AMB_VALIDATOR, 1),
      }),
      mockDb,
    });

    expect(mockDb.entities.Transaction.get(MESSAGE_ID)).to.equal(undefined);
    expect(mockDb.entities.TransactionExecution.getAll()).to.deep.equal([]);
    expect(mockDb.entities.Validator.get(`${AMB_VALIDATOR}-AMB`)?.lastActivity).to.equal(BigInt(CLAIMED_AT));
  });
});
