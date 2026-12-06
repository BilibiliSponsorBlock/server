# SponsorTimesDB

[vipUsers](#vipUsers)
[sponsorTimes](#sponsorTimes)
[userNames](#userNames)
[categoryVotes](#categoryVotes)
[lockCategories](#lockCategories)
[warnings](#warnings)
[shadowBannedUsers](#shadowBannedUsers)
[unlistedVideos](#unlistedVideos)
[config](#config)
[archivedSponsorTimes](#archivedSponsorTimes)
[contentLabels](#contentLabels)
[contentLabelEvidence](#contentLabelEvidence)

### vipUsers
| Name | Type | |
| -- | :--: | -- |
| userID | TEXT | not null |

| index | field |
| -- | :--: |
| vipUsers_index | userID |

### sponsorTimes

| Name | Type | |
| -- | :--: | -- |
| videoID | TEXT | not null |
| startTime | REAL | not null |
| endTime | REAL | not null |
| votes | INTEGER | not null |
| locked | INTEGER | not null, default '0' |
| incorrectVotes | INTEGER | not null, default 1 |
| UUID | TEXT | not null, unique |
| userID | TEXT | not null |
| timeSubmitted | INTEGER | not null |
| views | INTEGER | not null |
| category | TEXT | not null, default 'sponsor' |
| actionType | TEXT | not null, default 'skip' |
| service | TEXT | not null, default 'YouTube' |
| videoDuration | INTEGER | not null, default '0' |
| hidden | INTEGER | not null, default '0' |
| reputation | REAL | not null, default '0' |
| shadowHidden | INTEGER | not null |
| hashedVideoID | TEXT | not null, default '', sha256 |
| userAgent | TEXT | not null, default '' |
| description | TEXT | not null, default '' |

| index | field |
| -- | :--: |
| sponsorTime_timeSubmitted | timeSubmitted |
| sponsorTime_userID | userID |
| sponsorTimes_UUID | UUID |
| sponsorTimes_hashedVideoID | hashedVideoID, category |
| sponsorTimes_videoID | videoID, service, category, timeSubmitted |

### userNames

| Name | Type | |
| -- | :--: | -- |
| userID | TEXT | not null |
| userName | TEXT | not null |
| locked | INTEGER | not nul, default '0' |

| index | field |
| -- | :--: |
| userNames_userID | userID |

### categoryVotes

| Name | Type | |
| -- | :--: | -- |
| UUID | TEXT | not null |
| category | TEXT | not null |
| votes | INTEGER | not null, default 0 |

| index | field |
| -- | :--: |
| categoryVotes_UUID_public | UUID, category |

### lockCategories

| Name | Type | |
| -- | :--: | -- |
| videoID | TEXT | not null |
| userID | TEXT | not null |
| actionType | TEXT | not null, default 'skip' |
| category | TEXT | not null |
| hashedVideoID | TEXT | not null, default '' |
| reason | TEXT | not null, default '' |
| service | TEXT | not null, default 'YouTube' |

| index | field |
| -- | :--: |
| lockCategories_videoID | videoID, service, category |

### warnings

| Name | Type | |
| -- | :--: | -- |
| userID | TEXT | not null |
| issueTime | INTEGER | not null |
| issuerUserID | TEXT | not null |
| enabled | INTEGER | not null |
| reason | TEXT | not null, default '' |

| index | field |
| -- | :--: |
| warnings_index | userID |
| warnings_issueTime | issueTime |

### shadowBannedUsers

| Name | Type | |
| -- | :--: | -- |
| userID | TEXT | not null |

| index | field |
| -- | :--: |
| shadowBannedUsers_index | userID |

### videoInfo

| Name | Type | |
| -- | :--: | -- |
| videoID | TEXT | not null |
| channelID | TEXT | not null |
| title | TEXT | not null |
| published | REAL | not null |

| index | field |
| -- | :--: |
| videoInfo_videoID | timeSubmitted |
| videoInfo_channelID | userID |

### CID migration log (schema 45)

Schema 45 adds one public table, `cidMigrationLog`. A successful transaction updates the verified `sponsorTimes.cid` values and their private submission indexes, and inserts this log together. UUIDs, votes, views and hidden flags remain unchanged.

| Column | Type | Meaning |
| --- | --- | --- |
| `id` | TEXT PRIMARY KEY | Migration event UUID |
| `videoID`, `oldCid`, `newCid` | TEXT NOT NULL | BV and the source/destination CIDs |
| `migratedAt` | BIGINT NOT NULL | Event time in Unix milliseconds |
| `algorithm` | TEXT NOT NULL | Verification policy version |
| `duration` | REAL NOT NULL | Verified current video duration |
| `evidence` | TEXT NOT NULL | JSON comparison evidence, including original-source checks |
| `segments` | TEXT NOT NULL | JSON list of migrated UUIDs, original CIDs, ranges, categories, actions, durations and submission times |

Index: `cidMigrationLog_video_pair(videoID, oldCid, newCid, migratedAt)`. Failed checks and fingerprints use bounded local files with expiration; worker leases use expiring Redis keys. Playback queries do not read this table. See [the API contract](CID-Migration.md).

### contentLabels and contentLabelEvidence (schema 48)

Content labels are separate from SponsorBlock playback categories. A row is keyed by target type, target ID and category, and stores the community vote aggregate, publication state and source provenance. The text-based target and category fields allow new entity types and categories without a table migration.

| Column | Type | Meaning |
| --- | --- | --- |
| `id` | UUID PRIMARY KEY | Label identity, referenced by evidence and private votes |
| `targetType`, `targetID` | TEXT NOT NULL | `video` plus BVID, or `uploader` plus decimal UID |
| `category` | TEXT NOT NULL | Stable content-label key |
| `positiveVotes`, `negativeVotes` | INTEGER NOT NULL | Aggregate counts derived from the private vote ledger |
| `state` | TEXT NOT NULL | `pending`, `active`, `contested` or `rejected` |
| `source`, `sourceRef` | TEXT NOT NULL | `community` or pinned external reference and source URL |
| `createdAt`, `updatedAt` | BIGINT NOT NULL | Unix milliseconds |

`contentLabelEvidence` stores public evidence BVIDs. Its primary key is `(labelID, videoID)`; deleting the parent label cascades to its evidence. Active-feed queries are indexed by target type, category and target ID. Application-level exports include both public label tables and both private audit-ledger tables.

### unlistedVideos

| Name | Type | |
| -- | :--: | -- |
| videoID | TEXT | not null |
| year | TEXT | not null |
| views | TEXT | not null |
| channelID | TEXT | not null |
| timeSubmitted | INTEGER | not null |
| service | TEXT | not null, default 'YouTube' |

### config

| Name | Type | |
| -- | :--: | -- |
| key | TEXT | not null, unique |
| value | TEXT | not null |

### archivedSponsorTimes

| Name | Type | |
| -- | :--: | -- |
| videoID | TEXT | not null |
| startTime | REAL | not null |
| endTime | REAL | not null |
| votes | INTEGER | not null |
| locked | INTEGER | not null, default '0' |
| incorrectVotes | INTEGER | not null, default 1 |
| UUID | TEXT | not null, unique |
| userID | TEXT | not null |
| timeSubmitted | INTEGER | not null |
| views | INTEGER | not null |
| category | TEXT | not null, default 'sponsor' |
| actionType | TEXT | not null, default 'skip' |
| service | TEXT | not null, default 'YouTube' |
| videoDuration | INTEGER | not null, default '0' |
| hidden | INTEGER | not null, default '0' |
| reputation | REAL | not null, default '0' |
| shadowHidden | INTEGER | not null |
| hashedVideoID | TEXT | not null, default '', sha256 |
| userAgent | TEXT | not null, default '' |

# Private

[segment_daily_stats](#segment_daily_stats)
[votes](#votes)
[categoryVotes](#categoryVotes)
[sponsorTimes](#sponsorTimes)
[config](#config)
[ratings](#ratings)
[tempVipLog](#tempVipLog)
[userNameLogs](#userNameLogs)
[contentLabelVotes](#contentLabelVotes)
[contentLabelEvidenceSubmissions](#contentLabelEvidenceSubmissions)

### segment_daily_stats

Private schema version 16 adds daily skip collection. This table is not part of
public exports. See [Daily skip collection](Daily-Skip-Stats.md)
for counting, transaction and retention rules.

| Name | Type | Description |
| -- | -- | -- |
| stat_date | DATE | Server receipt date in Asia/Shanghai |
| service | TEXT | Service identifier |
| segment_uuid | TEXT | Existing segment UUID |
| contributor_public_id | TEXT | Stored segment owner; not a viewer ID |
| category | TEXT | Category at collection time |
| action_type | TEXT | Action at collection time |
| skip_count | BIGINT | Nonnegative accepted skip count |
| saved_ms | BIGINT | Nonnegative estimated saved milliseconds |
| updated_at | BIGINT | Latest receipt time in Unix milliseconds |

All columns are NOT NULL. The composite primary key is
`(stat_date, service, segment_uuid, category, action_type)`. No foreign key cascades
from the live segment table, and collection does not automatically expire rows.

### contentLabelVotes and contentLabelEvidenceSubmissions (private schema 18)

The private ledger stores hashed client user IDs and globally salted IP hashes. Raw user IDs and IP addresses are not stored. A client has at most one current vote per label; changing or withdrawing a vote updates this ledger and the public aggregate in one transaction.

| Table | Columns |
| --- | --- |
| `contentLabelVotes` | `labelID` UUID, hashed `userID`, `hashedIP`, `type` (-1 or 1), `timeSubmitted` |
| `contentLabelEvidenceSubmissions` | `labelID` UUID, `videoID`, hashed `userID`, `hashedIP`, `timeSubmitted` |

### votes

| Name | Type | |
| -- | :--: | -- |
| UUID | TEXT | not null |
| userID | TEXT | not null |
| hashedIP | TEXT | not null |
| type | INTEGER | not null |
| originalVoteType | INTEGER | not null | # Since type was reused to also specify the number of votes removed when less than 0, this is being used for the actual type

| index | field |
| -- | :--: |
| votes_userID | UUID |

### categoryVotes

| Name | Type | |
| -- | :--: | -- |
| UUID | TEXT | not null |
| userID | TEXT | not null |
| hashedIP | TEXT | not null |
| category | TEXT | not null |
| timeSubmitted | INTEGER | not null |

| index | field |
| -- | :--: |
| categoryVotes_UUID | UUID, userID, hasedIP, category |

### sponsorTimes

| Name | Type | |
| -- | :--: | -- |
| videoID | TEXT | not null |
| hashedIP | TEXT | not null |
| timeSubmitted | INTEGER | not null |
| service | TEXT | not null, default 'YouTube' |

| index | field |
| -- | :--: |
| sponsorTimes_hashedIP | hashedIP |
| privateDB_sponsorTimes_videoID_v2 | videoID, service |

### config

| Name | Type | |
| -- | :--: | -- |
| key | TEXT | not null |
| value | TEXT | not null |

### tempVipLog
| Name | Type | |
| -- | :--: | -- |
| issuerUserID | TEXT | not null |
| targetUserID | TEXT | not null |
| enabled | BOOLEAN | not null |
| updatedAt | INTEGER | not null |

### userNameLogs

| Name | Type | |
| -- | :--: | -- |
| userID | TEXT | not null |
| newUserName | TEXT | not null |
| oldUserName | TEXT | not null |
| updatedByAdmin | BOOLEAN | not null |
| updatedAt | INTEGER | not null |
