// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {FHE, ebool, euint8, euint32, externalEuint8} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaEthereumConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

/// @title SealedChamber (working title)
/// @notice A one-player psychological duel against an onchain House, built on the Zama Protocol (FHEVM).
///
/// The chamber holds 6 shells. How many are live is public; their order is encrypted and
/// nobody (player, House, or anyone reading the chain) can see it.
///
/// Every turn:
///  1. Sealed bid: the player submits an encrypted chip bid; the House bids an encrypted random amount.
///     Only the winner is revealed (ties go to the House). The losing bid is never revealed.
///  2. The bid winner takes the gun. A winning player is granted a private peek at the next shell
///     (FHE ACL: only the player can decrypt it). The House "knows" the shell only inside
///     encrypted computation.
///  3. The shooter aims at themselves or at the opponent. Aiming at the opponent may be a bluff.
///  4. A targeted opponent may DODGE (pay 3 chips to the shooter, the shell is ejected unseen)
///     or TAKE the shot. Only the fired shell is revealed.
///  5. When a chamber is spent (or the match ends), every shell of that chamber becomes publicly
///     decryptable, so anyone can audit that the order was fixed from the start.
///
/// Scoring: live shell = -1 HP for the target. Blank on yourself = +2 chips. Blank taken from the
/// opponent = +1 chip (nerve bonus). First side to 0 HP loses.
contract SealedChamber is ZamaEthereumConfig {
    uint8 public constant SHELLS = 6;
    uint8 public constant START_HP = 3;
    uint8 public constant START_CHIPS = 10;
    uint8 public constant RELOAD_CHIPS = 3;
    uint8 public constant DODGE_COST = 3;
    uint8 public constant SELF_BLANK_BONUS = 2;
    uint8 public constant NERVE_BONUS = 1;
    /// @dev House bids are uniform in [0, HOUSE_BID_RANGE - 1]; must be a power of two.
    uint8 public constant HOUSE_BID_RANGE = 8;

    enum Phase {
        None,
        Bidding,
        BidPending,
        PlayerAim,
        PlayerRespond,
        ShotPending,
        Over
    }

    enum Actor {
        None,
        Player,
        House
    }

    enum Outcome {
        None,
        Live,
        Blank,
        Dodged
    }

    struct Game {
        Phase phase;
        uint8 playerHp;
        uint8 houseHp;
        uint8 chamberNo;
        uint8 cursor;
        uint8 liveTotal;
        uint8 liveFired;
        uint8 blankFired;
        uint8 ejected;
        uint16 turn;
        Actor bidWinner;
        Actor shooter;
        Actor target;
        Actor winner;
        Outcome lastOutcome;
        euint8 playerChips;
        euint8 houseChips;
        euint8 lastPlayerBid;
        bytes32 pendingA;
        bytes32 pendingB;
        ebool[6] shells;
    }

    mapping(address => Game) private _games;
    /// @dev Every shell handle ever loaded for a player, in order. Spent chambers are publicly decryptable.
    mapping(address => bytes32[]) private _audit;

    event GameStarted(address indexed player);
    event ChamberLoaded(address indexed player, uint8 chamberNo, uint8 liveTotal);
    event BidPlaced(address indexed player, uint16 turn, bytes32 playerWinsHandle, bytes32 houseAimsAtPlayerHandle);
    event BidResolved(address indexed player, uint16 turn, bool playerWins, bool houseAimsAtPlayer);
    event ShotQueued(address indexed player, uint16 turn, Actor shooter, Actor target, bytes32 dodgedHandle, bytes32 liveHandle);
    event ShotResolved(address indexed player, uint16 turn, Actor shooter, Actor target, Outcome outcome);
    event ChamberRevealed(address indexed player, uint8 chamberNo);
    event GameOver(address indexed player, Actor winner);

    error WrongPhase(Phase expected, Phase actual);

    modifier inPhase(address player, Phase expected) {
        Phase actual = _games[player].phase;
        if (actual != expected) revert WrongPhase(expected, actual);
        _;
    }

    // ------------------------------------------------------------------
    // Player actions
    // ------------------------------------------------------------------

    /// @notice Start (or restart) a match against the House.
    function startGame() external {
        delete _games[msg.sender];
        delete _audit[msg.sender];
        Game storage g = _games[msg.sender];

        g.playerHp = START_HP;
        g.houseHp = START_HP;
        g.playerChips = FHE.asEuint8(START_CHIPS);
        g.houseChips = FHE.asEuint8(START_CHIPS);
        _shareChips(g, msg.sender);

        _loadChamber(g, msg.sender);
        g.phase = Phase.Bidding;
        emit GameStarted(msg.sender);
    }

    /// @notice Submit a sealed chip bid for the next shell. Bids above your stack are capped to your stack.
    function placeBid(externalEuint8 encryptedBid, bytes calldata inputProof) external inPhase(msg.sender, Phase.Bidding) {
        Game storage g = _games[msg.sender];

        euint8 bid = FHE.min(FHE.fromExternal(encryptedBid, inputProof), g.playerChips);
        euint8 houseBid = FHE.min(FHE.randEuint8(HOUSE_BID_RANGE), g.houseChips);
        ebool playerWins = FHE.gt(bid, houseBid);

        euint8 zero = FHE.asEuint8(0);
        g.playerChips = FHE.sub(g.playerChips, FHE.select(playerWins, bid, zero));
        g.houseChips = FHE.sub(g.houseChips, FHE.select(playerWins, zero, houseBid));
        g.lastPlayerBid = bid;
        FHE.allowThis(bid);
        FHE.allow(bid, msg.sender);
        _shareChips(g, msg.sender);

        // House policy, decided now and blind to everyone: aim at the player if the shell is live,
        // and bluff (aim at the player) on half of the blanks. Forced false when the player wins.
        ebool shell = g.shells[g.cursor];
        ebool houseAims = FHE.and(FHE.not(playerWins), FHE.or(shell, FHE.randEbool()));

        FHE.makePubliclyDecryptable(playerWins);
        FHE.makePubliclyDecryptable(houseAims);
        g.pendingA = FHE.toBytes32(playerWins);
        g.pendingB = FHE.toBytes32(houseAims);
        g.phase = Phase.BidPending;

        emit BidPlaced(msg.sender, g.turn + 1, g.pendingA, g.pendingB);
    }

    /// @notice Finish the bid with the KMS-signed public decryption of (playerWins, houseAimsAtPlayer).
    /// @dev Anyone may call this; the cleartexts are checked against the KMS signatures.
    function resolveBid(address player, bytes calldata abiEncodedCleartexts, bytes calldata decryptionProof)
        external
        inPhase(player, Phase.BidPending)
    {
        Game storage g = _games[player];
        bytes32[] memory handles = new bytes32[](2);
        handles[0] = g.pendingA;
        handles[1] = g.pendingB;
        FHE.checkSignatures(handles, abiEncodedCleartexts, decryptionProof);
        (bool playerWins, bool houseAimsAtPlayer) = abi.decode(abiEncodedCleartexts, (bool, bool));

        g.turn += 1;
        emit BidResolved(player, g.turn, playerWins, houseAimsAtPlayer);

        if (playerWins) {
            g.bidWinner = Actor.Player;
            g.shooter = Actor.Player;
            g.target = Actor.None;
            // The prize of the auction: a private look at the next shell.
            FHE.allow(g.shells[g.cursor], player);
            g.phase = Phase.PlayerAim;
        } else {
            g.bidWinner = Actor.House;
            g.shooter = Actor.House;
            if (houseAimsAtPlayer) {
                g.target = Actor.Player;
                g.phase = Phase.PlayerRespond;
            } else {
                g.target = Actor.House;
                _queueShot(g, player, FHE.asEbool(false));
            }
        }
    }

    /// @notice After winning the bid (and peeking), aim at yourself or at the House.
    function aim(bool atHouse) external inPhase(msg.sender, Phase.PlayerAim) {
        Game storage g = _games[msg.sender];
        if (atHouse) {
            g.target = Actor.House;
            // The House cannot see the shell either: it dodges on a coin flip, if it can pay.
            ebool houseDodges = FHE.and(FHE.randEbool(), FHE.ge(g.houseChips, DODGE_COST));
            _queueShot(g, msg.sender, houseDodges);
        } else {
            g.target = Actor.Player;
            _queueShot(g, msg.sender, FHE.asEbool(false));
        }
    }

    /// @notice The House is aiming at you. Dodge (costs 3 chips, only works if you have them) or take it.
    function respond(bool dodge) external inPhase(msg.sender, Phase.PlayerRespond) {
        Game storage g = _games[msg.sender];
        ebool dodged = dodge ? FHE.ge(g.playerChips, DODGE_COST) : FHE.asEbool(false);
        _queueShot(g, msg.sender, dodged);
    }

    /// @notice Finish the shot with the KMS-signed public decryption of (dodged, firedLive).
    function resolveShot(address player, bytes calldata abiEncodedCleartexts, bytes calldata decryptionProof)
        external
        inPhase(player, Phase.ShotPending)
    {
        Game storage g = _games[player];
        bytes32[] memory handles = new bytes32[](2);
        handles[0] = g.pendingA;
        handles[1] = g.pendingB;
        FHE.checkSignatures(handles, abiEncodedCleartexts, decryptionProof);
        (bool dodged, bool live) = abi.decode(abiEncodedCleartexts, (bool, bool));

        Outcome outcome;
        if (dodged) {
            outcome = Outcome.Dodged;
            g.ejected += 1;
            if (g.target == Actor.Player) {
                g.playerChips = FHE.sub(g.playerChips, DODGE_COST);
                g.houseChips = FHE.add(g.houseChips, DODGE_COST);
            } else {
                g.houseChips = FHE.sub(g.houseChips, DODGE_COST);
                g.playerChips = FHE.add(g.playerChips, DODGE_COST);
            }
        } else if (live) {
            outcome = Outcome.Live;
            g.liveFired += 1;
            if (g.target == Actor.Player) g.playerHp -= 1;
            else g.houseHp -= 1;
        } else {
            outcome = Outcome.Blank;
            g.blankFired += 1;
            uint8 bonus = g.shooter == g.target ? SELF_BLANK_BONUS : NERVE_BONUS;
            if (g.target == Actor.Player) g.playerChips = FHE.add(g.playerChips, bonus);
            else g.houseChips = FHE.add(g.houseChips, bonus);
        }
        g.lastOutcome = outcome;
        g.cursor += 1;
        emit ShotResolved(player, g.turn, g.shooter, g.target, outcome);

        if (g.playerHp == 0 || g.houseHp == 0) {
            g.winner = g.playerHp == 0 ? Actor.House : Actor.Player;
            g.phase = Phase.Over;
            _revealChamber(g, player);
            FHE.makePubliclyDecryptable(g.houseChips);
            _shareChips(g, player);
            emit GameOver(player, g.winner);
            return;
        }

        if (g.cursor == SHELLS) {
            _revealChamber(g, player);
            g.playerChips = FHE.add(g.playerChips, RELOAD_CHIPS);
            g.houseChips = FHE.add(g.houseChips, RELOAD_CHIPS);
            _loadChamber(g, player);
        }
        _shareChips(g, player);
        g.phase = Phase.Bidding;
    }

    // ------------------------------------------------------------------
    // Views
    // ------------------------------------------------------------------

    struct GameView {
        Phase phase;
        uint8 playerHp;
        uint8 houseHp;
        uint8 chamberNo;
        uint8 cursor;
        uint8 liveTotal;
        uint8 liveFired;
        uint8 blankFired;
        uint8 ejected;
        uint16 turn;
        Actor bidWinner;
        Actor shooter;
        Actor target;
        Actor winner;
        Outcome lastOutcome;
        bytes32 playerChips;
        bytes32 houseChips;
        bytes32 lastPlayerBid;
        bytes32 currentShell;
        bytes32 pendingA;
        bytes32 pendingB;
    }

    function getGame(address player) external view returns (GameView memory v) {
        Game storage g = _games[player];
        v.phase = g.phase;
        v.playerHp = g.playerHp;
        v.houseHp = g.houseHp;
        v.chamberNo = g.chamberNo;
        v.cursor = g.cursor;
        v.liveTotal = g.liveTotal;
        v.liveFired = g.liveFired;
        v.blankFired = g.blankFired;
        v.ejected = g.ejected;
        v.turn = g.turn;
        v.bidWinner = g.bidWinner;
        v.shooter = g.shooter;
        v.target = g.target;
        v.winner = g.winner;
        v.lastOutcome = g.lastOutcome;
        v.playerChips = FHE.toBytes32(g.playerChips);
        v.houseChips = FHE.toBytes32(g.houseChips);
        v.lastPlayerBid = FHE.toBytes32(g.lastPlayerBid);
        v.currentShell = g.cursor < SHELLS ? FHE.toBytes32(g.shells[g.cursor]) : bytes32(0);
        v.pendingA = g.pendingA;
        v.pendingB = g.pendingB;
    }

    /// @notice All shell handles loaded in this match, in firing order. Spent chambers can be public-decrypted.
    function getAudit(address player) external view returns (bytes32[] memory) {
        return _audit[player];
    }

    // ------------------------------------------------------------------
    // Internals
    // ------------------------------------------------------------------

    /// @dev Queue a shot at the current shell. `dodged` is encrypted; the shell is revealed only if it is fired.
    function _queueShot(Game storage g, address player, ebool dodged) private {
        ebool firedLive = FHE.and(FHE.not(dodged), g.shells[g.cursor]);
        FHE.makePubliclyDecryptable(dodged);
        FHE.makePubliclyDecryptable(firedLive);
        g.pendingA = FHE.toBytes32(dodged);
        g.pendingB = FHE.toBytes32(firedLive);
        g.phase = Phase.ShotPending;
        emit ShotQueued(player, g.turn, g.shooter, g.target, g.pendingA, g.pendingB);
    }

    /// @dev Load 6 shells with exactly `liveTotal` live ones in a uniformly random, encrypted order.
    /// Sequential sampling: shell i is live with probability remainingLive / remainingSlots, evaluated
    /// on encrypted values (r * slots < remainingLive * 2^16, with r uniform in [0, 2^16)).
    function _loadChamber(Game storage g, address player) private {
        g.chamberNo += 1;
        g.cursor = 0;
        g.liveFired = 0;
        g.blankFired = 0;
        g.ejected = 0;
        g.liveTotal = 2 + uint8(uint256(keccak256(abi.encode(block.prevrandao, player, g.chamberNo, block.number))) % 3);

        euint32 remainingScaled = FHE.asEuint32(uint32(g.liveTotal) << 16);
        for (uint8 i = 0; i < SHELLS; i++) {
            uint32 slots = uint32(SHELLS - i);
            euint32 draw = FHE.mul(FHE.asEuint32(FHE.randEuint16()), slots);
            ebool live = FHE.lt(draw, remainingScaled);
            if (i + 1 < SHELLS) {
                remainingScaled = FHE.sub(remainingScaled, FHE.mul(FHE.asEuint32(live), uint32(1) << 16));
            }
            FHE.allowThis(live);
            g.shells[i] = live;
            _audit[player].push(FHE.toBytes32(live));
        }
        emit ChamberLoaded(player, g.chamberNo, g.liveTotal);
    }

    function _revealChamber(Game storage g, address player) private {
        for (uint8 i = 0; i < SHELLS; i++) {
            FHE.makePubliclyDecryptable(g.shells[i]);
        }
        emit ChamberRevealed(player, g.chamberNo);
    }

    function _shareChips(Game storage g, address player) private {
        FHE.allowThis(g.playerChips);
        FHE.allow(g.playerChips, player);
        FHE.allowThis(g.houseChips);
    }
}
