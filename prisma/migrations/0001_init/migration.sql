-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "app";

-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "eval";

-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "exam";

-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "notify";

-- CreateEnum
CREATE TYPE "app"."Role" AS ENUM ('CANDIDATE', 'EXAM_ADMIN', 'FINANCE_ADMIN', 'SCANNING_OPERATOR', 'EVALUATOR', 'CONTROLLER', 'DEPARTMENT_OFFICER', 'SYSTEM_ADMIN');

-- CreateEnum
CREATE TYPE "app"."ApplicationStatus" AS ENUM ('SUBMITTED', 'PAYMENT_PENDING', 'PAID', 'ALLOCATED', 'UNALLOCATED', 'WITHDRAWN');

-- CreateEnum
CREATE TYPE "app"."PaymentKind" AS ENUM ('EXAM_FEE', 'OBJECTION_FEE');

-- CreateEnum
CREATE TYPE "app"."PaymentStatus" AS ENUM ('INITIATED', 'PENDING', 'SUCCEEDED', 'FAILED', 'WAIVED');

-- CreateEnum
CREATE TYPE "app"."RefundStatus" AS ENUM ('REQUESTED', 'PROCESSING', 'COMPLETED', 'FAILED');

-- CreateEnum
CREATE TYPE "exam"."CentreStatus" AS ENUM ('ACTIVE', 'CANCELLED');

-- CreateEnum
CREATE TYPE "exam"."SeatStatus" AS ENUM ('ACTIVE', 'CANCELLED', 'SUPERSEDED');

-- CreateEnum
CREATE TYPE "exam"."AdmitCardVersionStatus" AS ENUM ('PENDING', 'GENERATING', 'READY', 'INVALIDATED', 'FAILED');

-- CreateEnum
CREATE TYPE "exam"."AttendanceStatus" AS ENUM ('PRESENT', 'ABSENT');

-- CreateEnum
CREATE TYPE "exam"."ScanBatchStatus" AS ENUM ('UPLOADING', 'COMPLETE', 'PROCESSING', 'PROCESSED');

-- CreateEnum
CREATE TYPE "exam"."SheetStatus" AS ENUM ('RECEIVED', 'ACCEPTED', 'QUARANTINED', 'NEEDS_REVIEW', 'REVIEWED');

-- CreateEnum
CREATE TYPE "eval"."KeyStatus" AS ENUM ('PROVISIONAL', 'FINAL');

-- CreateEnum
CREATE TYPE "eval"."ObjectionStatus" AS ENUM ('PENDING_PAYMENT', 'PAID', 'UPHELD', 'REJECTED');

-- CreateEnum
CREATE TYPE "eval"."RevisionKind" AS ENUM ('PROVISIONAL', 'FINAL', 'CORRECTION');

-- CreateEnum
CREATE TYPE "eval"."RevisionStatus" AS ENUM ('BUILDING', 'READY', 'PUBLISHED', 'SUPERSEDED');

-- CreateEnum
CREATE TYPE "eval"."WorkflowState" AS ENUM ('QUEUED', 'RESCORING', 'NORMALISING', 'BUILDING_RESULTS', 'READY_TO_PUBLISH', 'COMPLETED', 'FAILED');

-- CreateEnum
CREATE TYPE "notify"."Channel" AS ENUM ('SMS', 'WHATSAPP');

-- CreateEnum
CREATE TYPE "notify"."NotificationState" AS ENUM ('PENDING', 'SENT', 'DELIVERED', 'FAILED');

-- CreateEnum
CREATE TYPE "notify"."DeliveryState" AS ENUM ('PENDING', 'DELIVERED', 'FAILED');

-- CreateTable
CREATE TABLE "app"."User" (
    "id" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "passwordHash" TEXT NOT NULL,
    "role" "app"."Role" NOT NULL,
    "departmentId" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "User_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "app"."Department" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Department_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "app"."CandidateProfile" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "fullName" TEXT NOT NULL,
    "dateOfBirth" DATE NOT NULL,
    "phone" TEXT NOT NULL,
    "category" TEXT NOT NULL DEFAULT 'GENERAL',
    "feeWaiverEligible" BOOLEAN NOT NULL DEFAULT false,
    "photoKey" TEXT,
    "photoChecksum" TEXT,
    "photoVersion" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CandidateProfile_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "app"."CandidatePhoto" (
    "id" TEXT NOT NULL,
    "candidateId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "objectKey" TEXT NOT NULL,
    "checksum" TEXT NOT NULL,
    "contentType" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CandidatePhoto_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "app"."Application" (
    "id" TEXT NOT NULL,
    "applicationNumber" TEXT NOT NULL,
    "candidateId" TEXT NOT NULL,
    "examId" TEXT NOT NULL,
    "status" "app"."ApplicationStatus" NOT NULL DEFAULT 'SUBMITTED',
    "pref1DistrictId" TEXT NOT NULL,
    "pref2DistrictId" TEXT NOT NULL,
    "pref3DistrictId" TEXT NOT NULL,
    "needsScribe" BOOLEAN NOT NULL DEFAULT false,
    "needsGroundFloor" BOOLEAN NOT NULL DEFAULT false,
    "accessibilityNote" TEXT,
    "submittedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Application_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "app"."ApplicationStatusHistory" (
    "id" TEXT NOT NULL,
    "applicationId" TEXT NOT NULL,
    "status" "app"."ApplicationStatus" NOT NULL,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ApplicationStatusHistory_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "app"."Payment" (
    "id" TEXT NOT NULL,
    "applicationId" TEXT NOT NULL,
    "kind" "app"."PaymentKind" NOT NULL,
    "objectionId" TEXT,
    "amountPaise" INTEGER NOT NULL,
    "status" "app"."PaymentStatus" NOT NULL DEFAULT 'INITIATED',
    "idempotencyKey" TEXT NOT NULL,
    "gatewayOrderId" TEXT,
    "gatewayTxnId" TEXT,
    "needsReconciliation" BOOLEAN NOT NULL DEFAULT false,
    "initiatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "settledAt" TIMESTAMP(3),
    "version" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Payment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "app"."PaymentTransaction" (
    "id" TEXT NOT NULL,
    "paymentId" TEXT NOT NULL,
    "gatewayEventId" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "outcome" TEXT NOT NULL,
    "decision" TEXT NOT NULL,
    "rawPayload" JSONB NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PaymentTransaction_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "app"."Refund" (
    "id" TEXT NOT NULL,
    "paymentId" TEXT NOT NULL,
    "objectionId" TEXT,
    "reason" TEXT NOT NULL DEFAULT 'OBJECTION_UPHELD',
    "amountPaise" INTEGER NOT NULL,
    "status" "app"."RefundStatus" NOT NULL DEFAULT 'REQUESTED',
    "idempotencyKey" TEXT NOT NULL,
    "gatewayRefundId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "Refund_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "app"."IdempotencyRecord" (
    "id" TEXT NOT NULL,
    "scope" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "requestHash" TEXT NOT NULL,
    "responseStatus" INTEGER,
    "responseBody" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "IdempotencyRecord_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "app"."AuditLog" (
    "id" TEXT NOT NULL,
    "actorId" TEXT,
    "actorRole" TEXT,
    "action" TEXT NOT NULL,
    "entityType" TEXT NOT NULL,
    "entityId" TEXT,
    "metadata" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AuditLog_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "app"."OutboxEvent" (
    "id" TEXT NOT NULL,
    "eventType" TEXT NOT NULL,
    "envelope" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "publishedAt" TIMESTAMP(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "OutboxEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "app"."InboxMessage" (
    "eventId" TEXT NOT NULL,
    "consumer" TEXT NOT NULL,
    "processedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "InboxMessage_pkey" PRIMARY KEY ("eventId")
);

-- CreateTable
CREATE TABLE "exam"."Exam" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "examDate" DATE NOT NULL,
    "feePaise" INTEGER NOT NULL DEFAULT 50000,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Exam_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "exam"."District" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,

    CONSTRAINT "District_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "exam"."Centre" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "districtId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "status" "exam"."CentreStatus" NOT NULL DEFAULT 'ACTIVE',
    "cancelledAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Centre_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "exam"."Shift" (
    "id" TEXT NOT NULL,
    "examId" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Shift_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "exam"."CentreShiftCapacity" (
    "id" TEXT NOT NULL,
    "centreId" TEXT NOT NULL,
    "shiftId" TEXT NOT NULL,
    "generalSeats" INTEGER NOT NULL,
    "accessibleSeats" INTEGER NOT NULL,
    "allocatedSeats" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "CentreShiftCapacity_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "exam"."CandidateSnapshot" (
    "applicationId" TEXT NOT NULL,
    "candidateId" TEXT NOT NULL,
    "applicationNumber" TEXT NOT NULL,
    "examId" TEXT NOT NULL,
    "fullName" TEXT NOT NULL,
    "dateOfBirth" TEXT NOT NULL,
    "pref1DistrictId" TEXT NOT NULL,
    "pref2DistrictId" TEXT NOT NULL,
    "pref3DistrictId" TEXT NOT NULL,
    "needsScribe" BOOLEAN NOT NULL,
    "needsGroundFloor" BOOLEAN NOT NULL,
    "submittedAt" TIMESTAMP(3) NOT NULL,
    "photoKey" TEXT,
    "photoVersion" INTEGER NOT NULL DEFAULT 0,
    "feeSettled" BOOLEAN NOT NULL DEFAULT false,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CandidateSnapshot_pkey" PRIMARY KEY ("applicationId")
);

-- CreateTable
CREATE TABLE "exam"."AllocationRun" (
    "id" TEXT NOT NULL,
    "examId" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "fingerprint" TEXT,
    "allocated" INTEGER NOT NULL DEFAULT 0,
    "unallocated" INTEGER NOT NULL DEFAULT 0,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "AllocationRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "exam"."SeatAllocation" (
    "id" TEXT NOT NULL,
    "applicationId" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "centreId" TEXT NOT NULL,
    "shiftId" TEXT NOT NULL,
    "seatNumber" INTEGER NOT NULL,
    "preferenceRank" INTEGER NOT NULL,
    "status" "exam"."SeatStatus" NOT NULL DEFAULT 'ACTIVE',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SeatAllocation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "exam"."UnallocatedCandidate" (
    "applicationId" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "UnallocatedCandidate_pkey" PRIMARY KEY ("applicationId")
);

-- CreateTable
CREATE TABLE "exam"."AccessibilityRequirement" (
    "id" TEXT NOT NULL,
    "applicationId" TEXT NOT NULL,
    "needsScribe" BOOLEAN NOT NULL,
    "needsGroundFloor" BOOLEAN NOT NULL,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AccessibilityRequirement_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "exam"."AdmitCard" (
    "id" TEXT NOT NULL,
    "applicationId" TEXT NOT NULL,
    "latestVersion" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AdmitCard_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "exam"."AdmitCardVersion" (
    "id" TEXT NOT NULL,
    "admitCardId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "status" "exam"."AdmitCardVersionStatus" NOT NULL DEFAULT 'PENDING',
    "priority" INTEGER NOT NULL DEFAULT 0,
    "allocationId" TEXT NOT NULL,
    "photoVersion" INTEGER NOT NULL,
    "objectKey" TEXT,
    "qrTokenHash" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lockedBy" TEXT,
    "lockedUntil" TIMESTAMP(3),
    "invalidatedReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "generatedAt" TIMESTAMP(3),

    CONSTRAINT "AdmitCardVersion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "exam"."Attendance" (
    "id" TEXT NOT NULL,
    "applicationId" TEXT NOT NULL,
    "shiftId" TEXT NOT NULL,
    "centreId" TEXT NOT NULL,
    "status" "exam"."AttendanceStatus" NOT NULL,
    "recordedAt" TIMESTAMP(3) NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Attendance_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "exam"."ScanBatch" (
    "id" TEXT NOT NULL,
    "batchKey" TEXT NOT NULL,
    "centreId" TEXT NOT NULL,
    "shiftId" TEXT NOT NULL,
    "status" "exam"."ScanBatchStatus" NOT NULL DEFAULT 'UPLOADING',
    "expectedChunks" INTEGER NOT NULL,
    "expectedSheets" INTEGER NOT NULL,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "ScanBatch_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "exam"."ScanUploadChunk" (
    "id" TEXT NOT NULL,
    "batchId" TEXT NOT NULL,
    "chunkIndex" INTEGER NOT NULL,
    "checksum" TEXT NOT NULL,
    "objectKey" TEXT NOT NULL,
    "sheetCount" INTEGER NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ScanUploadChunk_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "exam"."AnswerSheet" (
    "id" TEXT NOT NULL,
    "batchId" TEXT NOT NULL,
    "centreId" TEXT NOT NULL,
    "shiftId" TEXT NOT NULL,
    "rollNumber" TEXT NOT NULL,
    "applicationId" TEXT,
    "status" "exam"."SheetStatus" NOT NULL DEFAULT 'RECEIVED',
    "imageKey" TEXT NOT NULL,
    "checksum" TEXT NOT NULL,
    "responses" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AnswerSheet_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "exam"."SheetImage" (
    "id" TEXT NOT NULL,
    "sheetId" TEXT NOT NULL,
    "objectKey" TEXT NOT NULL,
    "checksum" TEXT NOT NULL,
    "width" INTEGER,
    "height" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SheetImage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "exam"."SheetReview" (
    "id" TEXT NOT NULL,
    "sheetId" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "resolution" TEXT,
    "reviewerId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedAt" TIMESTAMP(3),

    CONSTRAINT "SheetReview_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "exam"."ProcessingStatus" (
    "id" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "detail" JSONB,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProcessingStatus_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "exam"."AuditLog" (
    "id" TEXT NOT NULL,
    "actorId" TEXT,
    "action" TEXT NOT NULL,
    "entityType" TEXT NOT NULL,
    "entityId" TEXT,
    "metadata" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AuditLog_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "exam"."OutboxEvent" (
    "id" TEXT NOT NULL,
    "eventType" TEXT NOT NULL,
    "envelope" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "publishedAt" TIMESTAMP(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "OutboxEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "exam"."InboxMessage" (
    "eventId" TEXT NOT NULL,
    "consumer" TEXT NOT NULL,
    "processedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "InboxMessage_pkey" PRIMARY KEY ("eventId")
);

-- CreateTable
CREATE TABLE "eval"."Question" (
    "id" TEXT NOT NULL,
    "examId" TEXT NOT NULL,
    "shiftId" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "text" TEXT NOT NULL,
    "options" JSONB NOT NULL,

    CONSTRAINT "Question_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "eval"."AnswerKey" (
    "id" TEXT NOT NULL,
    "examId" TEXT NOT NULL,
    "shiftId" TEXT NOT NULL,

    CONSTRAINT "AnswerKey_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "eval"."AnswerKeyVersion" (
    "id" TEXT NOT NULL,
    "answerKeyId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "status" "eval"."KeyStatus" NOT NULL DEFAULT 'PROVISIONAL',
    "reason" TEXT NOT NULL,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AnswerKeyVersion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "eval"."AnswerKeyQuestion" (
    "id" TEXT NOT NULL,
    "versionId" TEXT NOT NULL,
    "questionNumber" INTEGER NOT NULL,
    "acceptedAnswers" TEXT[],
    "dropped" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "AnswerKeyQuestion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "eval"."Objection" (
    "id" TEXT NOT NULL,
    "applicationId" TEXT NOT NULL,
    "candidateId" TEXT NOT NULL,
    "shiftId" TEXT NOT NULL,
    "questionNumber" INTEGER NOT NULL,
    "answerKeyVersionId" TEXT NOT NULL,
    "claimedAnswer" TEXT NOT NULL,
    "justification" TEXT NOT NULL,
    "status" "eval"."ObjectionStatus" NOT NULL DEFAULT 'PENDING_PAYMENT',
    "feePaymentId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Objection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "eval"."ObjectionDecision" (
    "id" TEXT NOT NULL,
    "objectionId" TEXT NOT NULL,
    "upheld" BOOLEAN NOT NULL,
    "decidedBy" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "resultingKeyVersionId" TEXT,
    "decidedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ObjectionDecision_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "eval"."ScannedSheet" (
    "sheetId" TEXT NOT NULL,
    "applicationId" TEXT,
    "shiftId" TEXT NOT NULL,
    "checksum" TEXT NOT NULL,
    "responses" JSONB NOT NULL,
    "flaggedAbsent" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ScannedSheet_pkey" PRIMARY KEY ("sheetId")
);

-- CreateTable
CREATE TABLE "eval"."AttendanceFlag" (
    "applicationId" TEXT NOT NULL,
    "absent" BOOLEAN NOT NULL,
    "recordedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AttendanceFlag_pkey" PRIMARY KEY ("applicationId")
);

-- CreateTable
CREATE TABLE "eval"."ResultCandidate" (
    "applicationId" TEXT NOT NULL,
    "candidateId" TEXT NOT NULL,
    "applicationNumber" TEXT NOT NULL,
    "fullName" TEXT NOT NULL,
    "dateOfBirth" TEXT NOT NULL,

    CONSTRAINT "ResultCandidate_pkey" PRIMARY KEY ("applicationId")
);

-- CreateTable
CREATE TABLE "eval"."ScoreVersion" (
    "id" TEXT NOT NULL,
    "examId" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "algorithmVersion" TEXT NOT NULL,
    "keyVersions" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ScoreVersion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "eval"."Score" (
    "id" TEXT NOT NULL,
    "scoreVersionId" TEXT NOT NULL,
    "sheetId" TEXT NOT NULL,
    "applicationId" TEXT,
    "shiftId" TEXT NOT NULL,
    "sheetChecksum" TEXT NOT NULL,
    "answerKeyVersionId" TEXT NOT NULL,
    "algorithmVersion" TEXT NOT NULL,
    "correct" INTEGER NOT NULL,
    "wrong" INTEGER NOT NULL,
    "blank" INTEGER NOT NULL,
    "dropped" INTEGER NOT NULL,
    "rawMarks" DECIMAL(8,2) NOT NULL,
    "details" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Score_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "eval"."NormalisationVersion" (
    "id" TEXT NOT NULL,
    "scoreVersionId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "formulaVersion" TEXT NOT NULL,
    "overallMean" DECIMAL(20,10) NOT NULL,
    "overallStdDev" DECIMAL(20,10) NOT NULL,
    "candidateCount" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "NormalisationVersion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "eval"."ShiftStatistics" (
    "id" TEXT NOT NULL,
    "normalisationId" TEXT NOT NULL,
    "shiftId" TEXT NOT NULL,
    "candidateCount" INTEGER NOT NULL,
    "mean" DECIMAL(20,10) NOT NULL,
    "stdDev" DECIMAL(20,10) NOT NULL,
    "zeroSdPolicyApplied" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "ShiftStatistics_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "eval"."RescoringWorkflow" (
    "id" TEXT NOT NULL,
    "scoreVersionId" TEXT NOT NULL,
    "answerKeyVersionId" TEXT NOT NULL,
    "state" "eval"."WorkflowState" NOT NULL DEFAULT 'QUEUED',
    "totalSheets" INTEGER NOT NULL DEFAULT 0,
    "completedSheets" INTEGER NOT NULL DEFAULT 0,
    "failedSheets" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RescoringWorkflow_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "eval"."MeritList" (
    "id" TEXT NOT NULL,
    "examId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MeritList_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "eval"."ResultRevision" (
    "id" TEXT NOT NULL,
    "meritListId" TEXT NOT NULL,
    "examId" TEXT NOT NULL,
    "revisionNumber" INTEGER NOT NULL,
    "kind" "eval"."RevisionKind" NOT NULL,
    "status" "eval"."RevisionStatus" NOT NULL DEFAULT 'BUILDING',
    "reason" TEXT NOT NULL,
    "scoreVersionId" TEXT NOT NULL,
    "normalisationId" TEXT NOT NULL,
    "candidateCount" INTEGER NOT NULL DEFAULT 0,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "publishedAt" TIMESTAMP(3),

    CONSTRAINT "ResultRevision_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "eval"."MeritListRevision" (
    "id" TEXT NOT NULL,
    "revisionId" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MeritListRevision_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "eval"."CandidateResult" (
    "id" TEXT NOT NULL,
    "revisionId" TEXT NOT NULL,
    "applicationId" TEXT NOT NULL,
    "applicationNumber" TEXT NOT NULL,
    "fullName" TEXT NOT NULL,
    "rank" INTEGER NOT NULL,
    "rawMarks" DECIMAL(8,2) NOT NULL,
    "normalisedMarks" DECIMAL(8,2) NOT NULL,
    "correct" INTEGER NOT NULL,
    "wrong" INTEGER NOT NULL,
    "blank" INTEGER NOT NULL,
    "dropped" INTEGER NOT NULL,
    "dateOfBirth" TEXT NOT NULL,
    "scoreId" TEXT NOT NULL,
    "sheetChecksum" TEXT NOT NULL,
    "answerKeyVersionId" TEXT NOT NULL,
    "algorithmVersion" TEXT NOT NULL,
    "normalisationId" TEXT NOT NULL,
    "changeExplanation" TEXT,
    "previousNormalised" DECIMAL(8,2),

    CONSTRAINT "CandidateResult_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "eval"."PublicationSchedule" (
    "id" TEXT NOT NULL,
    "examId" TEXT NOT NULL,
    "scheduledFor" TIMESTAMP(3) NOT NULL,
    "revisionId" TEXT NOT NULL,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PublicationSchedule_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "eval"."ActiveResult" (
    "examId" TEXT NOT NULL,
    "activeRevisionId" TEXT NOT NULL,
    "scheduledFor" TIMESTAMP(3) NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ActiveResult_pkey" PRIMARY KEY ("examId")
);

-- CreateTable
CREATE TABLE "eval"."PublicationRevision" (
    "id" TEXT NOT NULL,
    "examId" TEXT NOT NULL,
    "revisionId" TEXT NOT NULL,
    "revisionNumber" INTEGER NOT NULL,
    "reason" TEXT NOT NULL,
    "publishedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "publishedBy" TEXT NOT NULL,

    CONSTRAINT "PublicationRevision_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "eval"."AuditLog" (
    "id" TEXT NOT NULL,
    "actorId" TEXT,
    "action" TEXT NOT NULL,
    "entityType" TEXT NOT NULL,
    "entityId" TEXT,
    "metadata" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AuditLog_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "eval"."OutboxEvent" (
    "id" TEXT NOT NULL,
    "eventType" TEXT NOT NULL,
    "envelope" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "publishedAt" TIMESTAMP(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "OutboxEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "eval"."InboxMessage" (
    "eventId" TEXT NOT NULL,
    "consumer" TEXT NOT NULL,
    "processedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "InboxMessage_pkey" PRIMARY KEY ("eventId")
);

-- CreateTable
CREATE TABLE "notify"."NotifyContact" (
    "candidateId" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "fullName" TEXT NOT NULL,

    CONSTRAINT "NotifyContact_pkey" PRIMARY KEY ("candidateId")
);

-- CreateTable
CREATE TABLE "notify"."Notification" (
    "id" TEXT NOT NULL,
    "candidateId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "businessKey" TEXT NOT NULL,
    "channel" "notify"."Channel" NOT NULL,
    "message" TEXT NOT NULL,
    "state" "notify"."NotificationState" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "receiptDeadline" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deliveredAt" TIMESTAMP(3),

    CONSTRAINT "Notification_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notify"."NotificationAttempt" (
    "id" TEXT NOT NULL,
    "notificationId" TEXT NOT NULL,
    "attemptNumber" INTEGER NOT NULL,
    "httpStatus" INTEGER,
    "vendorMessageId" TEXT,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "NotificationAttempt_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notify"."NotificationDeliveryReceipt" (
    "id" TEXT NOT NULL,
    "notificationId" TEXT NOT NULL,
    "vendorMessageId" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "NotificationDeliveryReceipt_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notify"."DepartmentSubscription" (
    "id" TEXT NOT NULL,
    "departmentId" TEXT NOT NULL,
    "examId" TEXT NOT NULL,
    "endpointUrl" TEXT NOT NULL,
    "signingSecret" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DepartmentSubscription_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notify"."DepartmentDelivery" (
    "id" TEXT NOT NULL,
    "subscriptionId" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "revisionNumber" INTEGER NOT NULL,
    "payload" JSONB NOT NULL,
    "state" "notify"."DeliveryState" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastError" TEXT,
    "receiptId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deliveredAt" TIMESTAMP(3),

    CONSTRAINT "DepartmentDelivery_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notify"."AuditLog" (
    "id" TEXT NOT NULL,
    "actorId" TEXT,
    "action" TEXT NOT NULL,
    "entityType" TEXT NOT NULL,
    "entityId" TEXT,
    "metadata" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AuditLog_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notify"."OutboxEvent" (
    "id" TEXT NOT NULL,
    "eventType" TEXT NOT NULL,
    "envelope" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "publishedAt" TIMESTAMP(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "OutboxEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notify"."InboxMessage" (
    "eventId" TEXT NOT NULL,
    "consumer" TEXT NOT NULL,
    "processedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "InboxMessage_pkey" PRIMARY KEY ("eventId")
);

-- CreateTable
CREATE TABLE "app"."ExamCatalog" (
    "examId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "examDate" TEXT NOT NULL,
    "feePaise" INTEGER NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ExamCatalog_pkey" PRIMARY KEY ("examId")
);

-- CreateTable
CREATE TABLE "app"."DistrictCatalog" (
    "districtId" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,

    CONSTRAINT "DistrictCatalog_pkey" PRIMARY KEY ("districtId")
);

-- CreateTable
CREATE TABLE "eval"."ShiftCatalog" (
    "shiftId" TEXT NOT NULL,
    "examId" TEXT NOT NULL,
    "code" TEXT NOT NULL,

    CONSTRAINT "ShiftCatalog_pkey" PRIMARY KEY ("shiftId")
);

-- CreateTable
CREATE TABLE "eval"."DepartmentVacancy" (
    "id" TEXT NOT NULL,
    "departmentId" TEXT NOT NULL,
    "examId" TEXT NOT NULL,
    "postName" TEXT NOT NULL,
    "vacancies" INTEGER NOT NULL,

    CONSTRAINT "DepartmentVacancy_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "app"."ObjectionRef" (
    "objectionId" TEXT NOT NULL,
    "applicationId" TEXT NOT NULL,
    "candidateId" TEXT NOT NULL,

    CONSTRAINT "ObjectionRef_pkey" PRIMARY KEY ("objectionId")
);

-- CreateIndex
CREATE UNIQUE INDEX "User_email_key" ON "app"."User"("email");

-- CreateIndex
CREATE INDEX "User_role_idx" ON "app"."User"("role");

-- CreateIndex
CREATE UNIQUE INDEX "Department_code_key" ON "app"."Department"("code");

-- CreateIndex
CREATE UNIQUE INDEX "CandidateProfile_userId_key" ON "app"."CandidateProfile"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "CandidatePhoto_candidateId_version_key" ON "app"."CandidatePhoto"("candidateId", "version");

-- CreateIndex
CREATE UNIQUE INDEX "Application_applicationNumber_key" ON "app"."Application"("applicationNumber");

-- CreateIndex
CREATE INDEX "Application_examId_submittedAt_idx" ON "app"."Application"("examId", "submittedAt");

-- CreateIndex
CREATE UNIQUE INDEX "Application_candidateId_examId_key" ON "app"."Application"("candidateId", "examId");

-- CreateIndex
CREATE INDEX "ApplicationStatusHistory_applicationId_createdAt_idx" ON "app"."ApplicationStatusHistory"("applicationId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "Payment_objectionId_key" ON "app"."Payment"("objectionId");

-- CreateIndex
CREATE UNIQUE INDEX "Payment_idempotencyKey_key" ON "app"."Payment"("idempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "Payment_gatewayOrderId_key" ON "app"."Payment"("gatewayOrderId");

-- CreateIndex
CREATE UNIQUE INDEX "Payment_gatewayTxnId_key" ON "app"."Payment"("gatewayTxnId");

-- CreateIndex
CREATE INDEX "Payment_applicationId_kind_idx" ON "app"."Payment"("applicationId", "kind");

-- CreateIndex
CREATE INDEX "Payment_status_initiatedAt_idx" ON "app"."Payment"("status", "initiatedAt");

-- CreateIndex
CREATE UNIQUE INDEX "PaymentTransaction_gatewayEventId_key" ON "app"."PaymentTransaction"("gatewayEventId");

-- CreateIndex
CREATE INDEX "PaymentTransaction_paymentId_receivedAt_idx" ON "app"."PaymentTransaction"("paymentId", "receivedAt");

-- CreateIndex
CREATE UNIQUE INDEX "Refund_paymentId_key" ON "app"."Refund"("paymentId");

-- CreateIndex
CREATE UNIQUE INDEX "Refund_objectionId_key" ON "app"."Refund"("objectionId");

-- CreateIndex
CREATE UNIQUE INDEX "Refund_idempotencyKey_key" ON "app"."Refund"("idempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "Refund_gatewayRefundId_key" ON "app"."Refund"("gatewayRefundId");

-- CreateIndex
CREATE UNIQUE INDEX "IdempotencyRecord_scope_key_key" ON "app"."IdempotencyRecord"("scope", "key");

-- CreateIndex
CREATE INDEX "AuditLog_entityType_entityId_idx" ON "app"."AuditLog"("entityType", "entityId");

-- CreateIndex
CREATE INDEX "AuditLog_createdAt_idx" ON "app"."AuditLog"("createdAt");

-- CreateIndex
CREATE INDEX "OutboxEvent_publishedAt_createdAt_idx" ON "app"."OutboxEvent"("publishedAt", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "District_code_key" ON "exam"."District"("code");

-- CreateIndex
CREATE UNIQUE INDEX "Centre_code_key" ON "exam"."Centre"("code");

-- CreateIndex
CREATE INDEX "Centre_districtId_status_idx" ON "exam"."Centre"("districtId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "Shift_examId_code_key" ON "exam"."Shift"("examId", "code");

-- CreateIndex
CREATE UNIQUE INDEX "CentreShiftCapacity_centreId_shiftId_key" ON "exam"."CentreShiftCapacity"("centreId", "shiftId");

-- CreateIndex
CREATE UNIQUE INDEX "CandidateSnapshot_applicationNumber_key" ON "exam"."CandidateSnapshot"("applicationNumber");

-- CreateIndex
CREATE INDEX "CandidateSnapshot_examId_feeSettled_submittedAt_idx" ON "exam"."CandidateSnapshot"("examId", "feeSettled", "submittedAt");

-- CreateIndex
CREATE INDEX "AllocationRun_examId_startedAt_idx" ON "exam"."AllocationRun"("examId", "startedAt");

-- CreateIndex
CREATE INDEX "SeatAllocation_applicationId_status_idx" ON "exam"."SeatAllocation"("applicationId", "status");

-- CreateIndex
CREATE INDEX "SeatAllocation_centreId_shiftId_status_idx" ON "exam"."SeatAllocation"("centreId", "shiftId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "AccessibilityRequirement_applicationId_key" ON "exam"."AccessibilityRequirement"("applicationId");

-- CreateIndex
CREATE UNIQUE INDEX "AdmitCard_applicationId_key" ON "exam"."AdmitCard"("applicationId");

-- CreateIndex
CREATE INDEX "AdmitCardVersion_status_priority_createdAt_idx" ON "exam"."AdmitCardVersion"("status", "priority", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "AdmitCardVersion_admitCardId_version_key" ON "exam"."AdmitCardVersion"("admitCardId", "version");

-- CreateIndex
CREATE UNIQUE INDEX "Attendance_applicationId_shiftId_key" ON "exam"."Attendance"("applicationId", "shiftId");

-- CreateIndex
CREATE UNIQUE INDEX "ScanBatch_batchKey_key" ON "exam"."ScanBatch"("batchKey");

-- CreateIndex
CREATE UNIQUE INDEX "ScanUploadChunk_batchId_chunkIndex_key" ON "exam"."ScanUploadChunk"("batchId", "chunkIndex");

-- CreateIndex
CREATE INDEX "AnswerSheet_batchId_status_idx" ON "exam"."AnswerSheet"("batchId", "status");

-- CreateIndex
CREATE INDEX "AnswerSheet_applicationId_idx" ON "exam"."AnswerSheet"("applicationId");

-- CreateIndex
CREATE INDEX "SheetReview_status_reason_idx" ON "exam"."SheetReview"("status", "reason");

-- CreateIndex
CREATE UNIQUE INDEX "SheetReview_sheetId_reason_key" ON "exam"."SheetReview"("sheetId", "reason");

-- CreateIndex
CREATE UNIQUE INDEX "ProcessingStatus_subject_key" ON "exam"."ProcessingStatus"("subject");

-- CreateIndex
CREATE INDEX "OutboxEvent_publishedAt_createdAt_idx" ON "exam"."OutboxEvent"("publishedAt", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "Question_examId_shiftId_number_key" ON "eval"."Question"("examId", "shiftId", "number");

-- CreateIndex
CREATE UNIQUE INDEX "AnswerKey_examId_shiftId_key" ON "eval"."AnswerKey"("examId", "shiftId");

-- CreateIndex
CREATE UNIQUE INDEX "AnswerKeyVersion_answerKeyId_version_key" ON "eval"."AnswerKeyVersion"("answerKeyId", "version");

-- CreateIndex
CREATE UNIQUE INDEX "AnswerKeyQuestion_versionId_questionNumber_key" ON "eval"."AnswerKeyQuestion"("versionId", "questionNumber");

-- CreateIndex
CREATE INDEX "Objection_status_idx" ON "eval"."Objection"("status");

-- CreateIndex
CREATE UNIQUE INDEX "Objection_applicationId_shiftId_questionNumber_answerKeyVer_key" ON "eval"."Objection"("applicationId", "shiftId", "questionNumber", "answerKeyVersionId");

-- CreateIndex
CREATE UNIQUE INDEX "ObjectionDecision_objectionId_key" ON "eval"."ObjectionDecision"("objectionId");

-- CreateIndex
CREATE INDEX "ScannedSheet_shiftId_idx" ON "eval"."ScannedSheet"("shiftId");

-- CreateIndex
CREATE UNIQUE INDEX "ResultCandidate_applicationNumber_key" ON "eval"."ResultCandidate"("applicationNumber");

-- CreateIndex
CREATE INDEX "Score_scoreVersionId_shiftId_idx" ON "eval"."Score"("scoreVersionId", "shiftId");

-- CreateIndex
CREATE UNIQUE INDEX "Score_scoreVersionId_sheetId_key" ON "eval"."Score"("scoreVersionId", "sheetId");

-- CreateIndex
CREATE UNIQUE INDEX "NormalisationVersion_scoreVersionId_version_key" ON "eval"."NormalisationVersion"("scoreVersionId", "version");

-- CreateIndex
CREATE UNIQUE INDEX "ShiftStatistics_normalisationId_shiftId_key" ON "eval"."ShiftStatistics"("normalisationId", "shiftId");

-- CreateIndex
CREATE UNIQUE INDEX "MeritList_examId_key" ON "eval"."MeritList"("examId");

-- CreateIndex
CREATE UNIQUE INDEX "ResultRevision_meritListId_revisionNumber_key" ON "eval"."ResultRevision"("meritListId", "revisionNumber");

-- CreateIndex
CREATE UNIQUE INDEX "MeritListRevision_revisionId_key" ON "eval"."MeritListRevision"("revisionId");

-- CreateIndex
CREATE INDEX "CandidateResult_revisionId_rank_idx" ON "eval"."CandidateResult"("revisionId", "rank");

-- CreateIndex
CREATE UNIQUE INDEX "CandidateResult_revisionId_applicationId_key" ON "eval"."CandidateResult"("revisionId", "applicationId");

-- CreateIndex
CREATE UNIQUE INDEX "CandidateResult_revisionId_applicationNumber_key" ON "eval"."CandidateResult"("revisionId", "applicationNumber");

-- CreateIndex
CREATE UNIQUE INDEX "PublicationSchedule_examId_key" ON "eval"."PublicationSchedule"("examId");

-- CreateIndex
CREATE UNIQUE INDEX "PublicationRevision_revisionId_key" ON "eval"."PublicationRevision"("revisionId");

-- CreateIndex
CREATE INDEX "PublicationRevision_examId_revisionNumber_idx" ON "eval"."PublicationRevision"("examId", "revisionNumber");

-- CreateIndex
CREATE INDEX "OutboxEvent_publishedAt_createdAt_idx" ON "eval"."OutboxEvent"("publishedAt", "createdAt");

-- CreateIndex
CREATE INDEX "Notification_state_nextAttemptAt_idx" ON "notify"."Notification"("state", "nextAttemptAt");

-- CreateIndex
CREATE INDEX "Notification_candidateId_idx" ON "notify"."Notification"("candidateId");

-- CreateIndex
CREATE UNIQUE INDEX "Notification_businessKey_channel_key" ON "notify"."Notification"("businessKey", "channel");

-- CreateIndex
CREATE UNIQUE INDEX "NotificationAttempt_notificationId_attemptNumber_key" ON "notify"."NotificationAttempt"("notificationId", "attemptNumber");

-- CreateIndex
CREATE UNIQUE INDEX "NotificationDeliveryReceipt_vendorMessageId_key" ON "notify"."NotificationDeliveryReceipt"("vendorMessageId");

-- CreateIndex
CREATE UNIQUE INDEX "DepartmentSubscription_departmentId_examId_key" ON "notify"."DepartmentSubscription"("departmentId", "examId");

-- CreateIndex
CREATE INDEX "DepartmentDelivery_state_nextAttemptAt_idx" ON "notify"."DepartmentDelivery"("state", "nextAttemptAt");

-- CreateIndex
CREATE UNIQUE INDEX "DepartmentDelivery_subscriptionId_eventId_key" ON "notify"."DepartmentDelivery"("subscriptionId", "eventId");

-- CreateIndex
CREATE INDEX "OutboxEvent_publishedAt_createdAt_idx" ON "notify"."OutboxEvent"("publishedAt", "createdAt");

-- CreateIndex
CREATE INDEX "ShiftCatalog_examId_idx" ON "eval"."ShiftCatalog"("examId");

-- CreateIndex
CREATE UNIQUE INDEX "DepartmentVacancy_departmentId_examId_postName_key" ON "eval"."DepartmentVacancy"("departmentId", "examId", "postName");

-- AddForeignKey
ALTER TABLE "app"."User" ADD CONSTRAINT "User_departmentId_fkey" FOREIGN KEY ("departmentId") REFERENCES "app"."Department"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "app"."CandidateProfile" ADD CONSTRAINT "CandidateProfile_userId_fkey" FOREIGN KEY ("userId") REFERENCES "app"."User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "app"."CandidatePhoto" ADD CONSTRAINT "CandidatePhoto_candidateId_fkey" FOREIGN KEY ("candidateId") REFERENCES "app"."CandidateProfile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "app"."Application" ADD CONSTRAINT "Application_candidateId_fkey" FOREIGN KEY ("candidateId") REFERENCES "app"."CandidateProfile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "app"."ApplicationStatusHistory" ADD CONSTRAINT "ApplicationStatusHistory_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "app"."Application"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "app"."Payment" ADD CONSTRAINT "Payment_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "app"."Application"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "app"."PaymentTransaction" ADD CONSTRAINT "PaymentTransaction_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "app"."Payment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "app"."Refund" ADD CONSTRAINT "Refund_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "app"."Payment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "exam"."Centre" ADD CONSTRAINT "Centre_districtId_fkey" FOREIGN KEY ("districtId") REFERENCES "exam"."District"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "exam"."Shift" ADD CONSTRAINT "Shift_examId_fkey" FOREIGN KEY ("examId") REFERENCES "exam"."Exam"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "exam"."CentreShiftCapacity" ADD CONSTRAINT "CentreShiftCapacity_centreId_fkey" FOREIGN KEY ("centreId") REFERENCES "exam"."Centre"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "exam"."CentreShiftCapacity" ADD CONSTRAINT "CentreShiftCapacity_shiftId_fkey" FOREIGN KEY ("shiftId") REFERENCES "exam"."Shift"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "exam"."AdmitCardVersion" ADD CONSTRAINT "AdmitCardVersion_admitCardId_fkey" FOREIGN KEY ("admitCardId") REFERENCES "exam"."AdmitCard"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "exam"."ScanUploadChunk" ADD CONSTRAINT "ScanUploadChunk_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "exam"."ScanBatch"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "exam"."AnswerSheet" ADD CONSTRAINT "AnswerSheet_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "exam"."ScanBatch"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "exam"."SheetImage" ADD CONSTRAINT "SheetImage_sheetId_fkey" FOREIGN KEY ("sheetId") REFERENCES "exam"."AnswerSheet"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "exam"."SheetReview" ADD CONSTRAINT "SheetReview_sheetId_fkey" FOREIGN KEY ("sheetId") REFERENCES "exam"."AnswerSheet"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "eval"."AnswerKeyVersion" ADD CONSTRAINT "AnswerKeyVersion_answerKeyId_fkey" FOREIGN KEY ("answerKeyId") REFERENCES "eval"."AnswerKey"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "eval"."AnswerKeyQuestion" ADD CONSTRAINT "AnswerKeyQuestion_versionId_fkey" FOREIGN KEY ("versionId") REFERENCES "eval"."AnswerKeyVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "eval"."ObjectionDecision" ADD CONSTRAINT "ObjectionDecision_objectionId_fkey" FOREIGN KEY ("objectionId") REFERENCES "eval"."Objection"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "eval"."Score" ADD CONSTRAINT "Score_scoreVersionId_fkey" FOREIGN KEY ("scoreVersionId") REFERENCES "eval"."ScoreVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "eval"."NormalisationVersion" ADD CONSTRAINT "NormalisationVersion_scoreVersionId_fkey" FOREIGN KEY ("scoreVersionId") REFERENCES "eval"."ScoreVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "eval"."ShiftStatistics" ADD CONSTRAINT "ShiftStatistics_normalisationId_fkey" FOREIGN KEY ("normalisationId") REFERENCES "eval"."NormalisationVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "eval"."RescoringWorkflow" ADD CONSTRAINT "RescoringWorkflow_scoreVersionId_fkey" FOREIGN KEY ("scoreVersionId") REFERENCES "eval"."ScoreVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "eval"."ResultRevision" ADD CONSTRAINT "ResultRevision_meritListId_fkey" FOREIGN KEY ("meritListId") REFERENCES "eval"."MeritList"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "eval"."CandidateResult" ADD CONSTRAINT "CandidateResult_revisionId_fkey" FOREIGN KEY ("revisionId") REFERENCES "eval"."ResultRevision"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notify"."NotificationAttempt" ADD CONSTRAINT "NotificationAttempt_notificationId_fkey" FOREIGN KEY ("notificationId") REFERENCES "notify"."Notification"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notify"."NotificationDeliveryReceipt" ADD CONSTRAINT "NotificationDeliveryReceipt_notificationId_fkey" FOREIGN KEY ("notificationId") REFERENCES "notify"."Notification"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notify"."DepartmentDelivery" ADD CONSTRAINT "DepartmentDelivery_subscriptionId_fkey" FOREIGN KEY ("subscriptionId") REFERENCES "notify"."DepartmentSubscription"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ===== Hand-written constraints (prisma/sql/constraints.sql) =====
-- Constraints Prisma's schema language cannot express. Appended to the init migration.
-- Each one protects a business invariant AT THE DATABASE, so no application bug or race can violate it.

-- INVARIANT: a candidate is never charged twice for one application.
-- At most one "live" exam-fee payment per application (INITIATED/PENDING/SUCCEEDED/WAIVED).
-- A FAILED attempt does not block a retry.
CREATE UNIQUE INDEX "Payment_one_live_exam_fee"
  ON app."Payment" ("applicationId")
  WHERE kind = 'EXAM_FEE' AND status IN ('INITIATED','PENDING','SUCCEEDED','WAIVED');

ALTER TABLE app."Payment" ADD CONSTRAINT "Payment_amount_nonneg" CHECK ("amountPaise" >= 0);
ALTER TABLE app."Payment" ADD CONSTRAINT "Payment_fee_amounts"
  CHECK ((kind = 'EXAM_FEE' AND "amountPaise" IN (0, 50000)) OR (kind = 'OBJECTION_FEE' AND "amountPaise" = 10000));
ALTER TABLE app."Refund" ADD CONSTRAINT "Refund_amount_fixed" CHECK ("amountPaise" IN (10000, 50000));

-- INVARIANT: capacity is never exceeded (even if two allocators race).
ALTER TABLE exam."CentreShiftCapacity" ADD CONSTRAINT "Capacity_not_exceeded"
  CHECK ("allocatedSeats" >= 0 AND "allocatedSeats" <= "generalSeats" + "accessibleSeats");
ALTER TABLE exam."CentreShiftCapacity" ADD CONSTRAINT "Capacity_nonneg" CHECK ("generalSeats" >= 0 AND "accessibleSeats" >= 0);

-- INVARIANT: each candidate holds exactly ONE active seat, and a physical seat is held by at most one candidate.
CREATE UNIQUE INDEX "SeatAllocation_one_active_per_application"
  ON exam."SeatAllocation" ("applicationId") WHERE status = 'ACTIVE';
CREATE UNIQUE INDEX "SeatAllocation_one_active_per_seat"
  ON exam."SeatAllocation" ("centreId", "shiftId", "seatNumber") WHERE status = 'ACTIVE';

-- INVARIANT: only one non-invalidated admit card version is current per application.
CREATE UNIQUE INDEX "AdmitCardVersion_one_current"
  ON exam."AdmitCardVersion" ("admitCardId") WHERE status IN ('PENDING','GENERATING','READY');

-- INVARIANT: answer key versions are IMMUTABLE (history can't be rewritten).
CREATE FUNCTION eval.forbid_mutation() RETURNS trigger AS $$
BEGIN RAISE EXCEPTION '% on %.% is not allowed: rows are immutable', TG_OP, TG_TABLE_SCHEMA, TG_TABLE_NAME; END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER answer_key_version_immutable BEFORE UPDATE OR DELETE ON eval."AnswerKeyVersion"
  FOR EACH ROW EXECUTE FUNCTION eval.forbid_mutation();
CREATE TRIGGER answer_key_question_immutable BEFORE UPDATE OR DELETE ON eval."AnswerKeyQuestion"
  FOR EACH ROW EXECUTE FUNCTION eval.forbid_mutation();
CREATE TRIGGER score_immutable BEFORE UPDATE OR DELETE ON eval."Score"
  FOR EACH ROW EXECUTE FUNCTION eval.forbid_mutation();
CREATE TRIGGER candidate_result_immutable BEFORE UPDATE OR DELETE ON eval."CandidateResult"
  FOR EACH ROW EXECUTE FUNCTION eval.forbid_mutation();
-- Payment transaction log is append-only.
CREATE FUNCTION app.forbid_mutation() RETURNS trigger AS $$
BEGIN RAISE EXCEPTION '% on %.% is not allowed: append-only', TG_OP, TG_TABLE_SCHEMA, TG_TABLE_NAME; END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER payment_tx_append_only BEFORE UPDATE OR DELETE ON app."PaymentTransaction"
  FOR EACH ROW EXECUTE FUNCTION app.forbid_mutation();

-- INVARIANT: a published revision's result rows can't change; only one active result per exam (PK) already.
ALTER TABLE eval."ResultRevision" ADD CONSTRAINT "ResultRevision_number_positive" CHECK ("revisionNumber" >= 1);

-- Query-path indexes (partial) for worker polling.
CREATE INDEX "Outbox_app_unpublished" ON app."OutboxEvent" ("createdAt") WHERE "publishedAt" IS NULL;
CREATE INDEX "Outbox_exam_unpublished" ON exam."OutboxEvent" ("createdAt") WHERE "publishedAt" IS NULL;
CREATE INDEX "Outbox_eval_unpublished" ON eval."OutboxEvent" ("createdAt") WHERE "publishedAt" IS NULL;
CREATE INDEX "Outbox_notify_unpublished" ON notify."OutboxEvent" ("createdAt") WHERE "publishedAt" IS NULL;
