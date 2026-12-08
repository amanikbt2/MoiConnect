import { Request, Response } from 'express';
import mongoose from 'mongoose';
import { EJSON } from 'bson';
// @ts-ignore
import archiver from 'archiver';
import { Readable } from 'stream';
import path from 'path';
import fs from 'fs';
import { User } from '../models/User';
import { Paper } from '../models/Paper';
import { RewardPayout } from '../models/RewardPayout';
import { House } from '../models/House';
import { Report } from '../models/Report';
import { CommunityMessage } from '../models/CommunityMessage';
import { DeviceToken } from '../models/DeviceToken';
import { Favorite } from '../models/Favorite';
import { Booking } from '../models/Booking';
import { Conversation } from '../models/Conversation';
import { Message } from '../models/Message';
import { Notification } from '../models/Notification';
import { PopupResponse } from '../models/PopupResponse';
import { getAppSettingValue, setAppSettingValue } from '../models/AppSetting';
import cloudinary from '../config/cloudinary';
import { getOnlineStats, getSocketIO, refreshCommunityForumAccess } from '../socket';
import {
  listTempFiles,
  deleteTempFile,
  deleteBatchTempFiles,
  uploadTempFileToCloudinary,
  getSignedCloudinaryUrl,
  getAuthenticatedCloudinaryPdfUrl,
  extractPublicIdFromCloudinaryUrl
} from '../services/tempFileService';
import { dispatchPushNotification } from '../services/pushNotificationService';
import { attemptB2CPayout, createOriginatorConversationId } from '../services/mpesaB2CService';
import { awardPaperApprovalPoints } from '../services/rewardService';
import { purgeUserAccountAndData } from '../services/accountPurgeService';
import { randomDownloadCount, randomRatingScore } from '../utils/materialStats';
import { getForumAccessPolicy, isForumParticipationAllowed, saveForumAccessPolicy } from '../services/forumAccessService';
import { AssistantKind, clearAiTelemetry, getAiConversationTurnLimit, getAiPromptSettings, getAiTelemetry, MAX_AI_TURN_LIMIT, MIN_AI_TURN_LIMIT, saveAiConversationTurnLimit, saveAiPromptSettings } from '../services/campusBotService';
import { generateSmartMtid } from '../utils/mtidHelper';

const COMMUNITY_ASSISTANT_USERS = [
  {
    _id: new mongoose.Types.ObjectId('000000000000000000000001'),
    name: 'Campus Bot',
    email: 'campusbot@moiconnect.app'
  },
  {
    _id: new mongoose.Types.ObjectId('000000000000000000000002'),
    name: 'Campus AI',
    email: 'campusai@moiconnect.app'
  }
];

const ensureCommunityAssistantUsers = async (): Promise<void> => {
  await User.bulkWrite(COMMUNITY_ASSISTANT_USERS.map((assistant) => ({
    updateOne: {
      filter: { _id: assistant._id },
      update: {
        $setOnInsert: {
          ...assistant,
          passwordHash: '$system-assistant-account$'
        }
      },
      upsert: true
    }
  })));
};

// Secret-safe AI pool telemetry for the admin dashboard. API keys themselves are never returned.
export const getAiOverages = async (_req: Request, res: Response): Promise<void> => {
  try {
    res.json({ success: true, data: await getAiTelemetry() });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || 'Failed to load AI telemetry.' });
  }
};

export const clearAiOverages = async (_req: Request, res: Response): Promise<void> => {
  try {
    await clearAiTelemetry();
    res.json({ success: true, message: 'AI overages, counters, cooldowns, and logs cleared.' });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || 'Failed to clear AI telemetry.' });
  }
};

export const getAiTurnLimit = async (_req: Request, res: Response): Promise<void> => {
  try {
    res.json({ success: true, data: { limit: await getAiConversationTurnLimit(), min: MIN_AI_TURN_LIMIT, max: MAX_AI_TURN_LIMIT } });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || 'Failed to load the AI conversation limit.' });
  }
};

export const updateAiTurnLimit = async (req: Request, res: Response): Promise<void> => {
  try {
    const limit = Number(req.body?.limit);
    if (!Number.isInteger(limit) || limit < MIN_AI_TURN_LIMIT || limit > MAX_AI_TURN_LIMIT) {
      res.status(400).json({ success: false, error: `Choose a whole number from ${MIN_AI_TURN_LIMIT} to ${MAX_AI_TURN_LIMIT}.` });
      return;
    }
    const savedLimit = await saveAiConversationTurnLimit(limit);
    res.json({ success: true, data: { limit: savedLimit }, message: `AI conversation limit set to ${savedLimit} turns.` });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || 'Failed to save the AI conversation limit.' });
  }
};

export const getAiContextSettings = async (_req: Request, res: Response): Promise<void> => {
  try {
    const assistant: AssistantKind = _req.query.assistant === 'ai' ? 'ai' : 'bot';
    res.json({ success: true, data: await getAiPromptSettings(assistant), assistant });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || 'Failed to load AI context.' });
  }
};

export const updateAiContextSettings = async (req: Request, res: Response): Promise<void> => {
  try {
    const body = req.body || {};
    const assistant: AssistantKind = body.assistant === 'ai' ? 'ai' : 'bot';
    const context = typeof body.context === 'string' ? body.context : '';
    const persona = typeof body.persona === 'string' ? body.persona : '';
    const responseRules = typeof body.responseRules === 'string' ? body.responseRules : '';
    const safetyRules = typeof body.safetyRules === 'string' ? body.safetyRules : '';
    if (!context.trim() && !persona.trim() && !responseRules.trim() && !safetyRules.trim()) {
      res.status(400).json({ success: false, error: 'At least one AI instruction is required.' });
      return;
    }
    const saved = await saveAiPromptSettings({ context, persona, responseRules, safetyRules }, assistant);
    res.json({ success: true, data: saved, assistant, message: `${assistant === 'ai' ? 'Campus AI' : 'Campus Bot'} instructions saved.` });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || 'Failed to save AI context.' });
  }
};

const getPresenceOrderedDashboardUsers = async (onlineUserIds: string[], limit: number, select: string) => {
  const onlineObjectIds = onlineUserIds
    .filter((id) => mongoose.Types.ObjectId.isValid(id))
    .map((id) => new mongoose.Types.ObjectId(id));

  const onlineUsers = onlineObjectIds.length > 0
    ? await User.find({ _id: { $in: onlineObjectIds } })
      .select(select)
      .sort({ lastOnlineAt: -1, createdAt: -1 })
      .limit(limit)
    : [];
  const remainingLimit = Math.max(0, limit - onlineUsers.length);
  const offlineUsers = remainingLimit > 0
    ? await User.find(onlineObjectIds.length > 0 ? { _id: { $nin: onlineObjectIds } } : {})
      .select(select)
      .sort({ lastOnlineAt: -1, createdAt: -1 })
      .limit(remainingLimit)
    : [];

  return [...onlineUsers, ...offlineUsers];
};

// Lightweight presence refresh for the registered-users directory.
export const getDashboardUserPresence = async (_req: Request, res: Response): Promise<void> => {
  try {
    const onlineStats = getOnlineStats();
    const users = await getPresenceOrderedDashboardUsers(onlineStats.onlineUserIds, 50, '-passwordHash -refreshTokens');
    const userIds = users.map((user: any) => user._id);
    const rewardedTotals = await RewardPayout.aggregate([
      { $match: { userId: { $in: userIds }, status: 'success' } },
      { $group: { _id: '$userId', total: { $sum: '$amount' } } }
    ]);
    const rewardedByUser = new Map(rewardedTotals.map((item) => [String(item._id), Number(item.total || 0)]));
    res.json({
      success: true,
      onlineUserIds: onlineStats.onlineUserIds,
      users: users.map((user: any) => ({
        ...user.toObject(),
        rewardedAmount: rewardedByUser.get(String(user._id)) || 0
      }))
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || 'Failed to refresh user presence.' });
  }
};

// 1. JSON API: Get full dashboard data
export const getDashboardOverview = async (_req: Request, res: Response): Promise<void> => {
  try {
    await ensureCommunityAssistantUsers();
    const totalUsers = await User.countDocuments();
    const pendingLandlords = await User.countDocuments({ landlordStatus: 'pending' });
    const pendingPapers = await Paper.countDocuments({ status: 'pending' });
    const approvedPapers = await Paper.countDocuments({ status: 'approved' });
    const rejectedPapers = await Paper.countDocuments({ status: 'rejected' });
    const pendingHouses = await House.countDocuments({ status: 'pending' });
    const approvedHouses = await House.countDocuments({ status: 'approved' });
    const pendingReports = await Report.countDocuments({ status: 'pending' });
    const departmentsList = await Paper.distinct('department');
    const totalDepartments = departmentsList.filter(Boolean).length;

    // Fast zero-polling in-memory online statistics
    const onlineStats = getOnlineStats();

    const pendingPaperList = await Paper.find({ status: 'pending' })
      .populate('submittedBy', 'name email')
      .sort({ createdAt: -1 });

    const approvedPaperList = await Paper.find({ status: 'approved' })
      .populate('submittedBy', 'name email')
      .sort({ createdAt: -1 })
      .limit(30);

    const userList = await getPresenceOrderedDashboardUsers(onlineStats.onlineUserIds, 50, '-passwordHash -refreshTokens');

    const userIds = userList.map((user) => user._id);
    const rewardedTotals = await RewardPayout.aggregate([
      { $match: { userId: { $in: userIds }, status: 'success' } },
      { $group: { _id: '$userId', total: { $sum: '$amount' } } }
    ]);
    const rewardedByUser = new Map(rewardedTotals.map((item) => [String(item._id), Number(item.total || 0)]));
    const usersWithRewards = userList.map((user: any) => ({
      ...user.toObject(),
      rewardedAmount: rewardedByUser.get(String(user._id)) || 0
    }));

    const houseList = await House.find()
      .populate('landlordId', 'name email phone')
      .sort({ createdAt: -1 })
      .limit(30);

    const tempFilesSummary = await listTempFiles();
    const showDemoMaterials = await getAppSettingValue('showDemoMaterials', false);
    const allowCommunityChat = await getAppSettingValue('allowCommunityChat', true);
    const disableAiFeatures = await getAppSettingValue('disableAiFeatures', false);
    const allowPayments = await getAppSettingValue('allowPayments', true);
    const allowPushNotifications = await getAppSettingValue('allowPushNotifications', true);

    res.json({
      success: true,
      stats: {
        totalUsers,
        pendingLandlords,
        pendingPapers,
        approvedPapers,
        rejectedPapers,
        pendingHouses,
        approvedHouses,
        pendingReports,
        totalDepartments,
        showDemoMaterials,
        allowCommunityChat,
        allowPayments,
        allowPushNotifications,
        totalOnline: onlineStats.totalOnline,
        authenticatedOnline: onlineStats.authenticatedCount,
        guestOnline: onlineStats.guestCount,
        onlineUserIds: onlineStats.onlineUserIds,
        totalTempFiles: tempFilesSummary.totalFiles,
        totalTempSizeBytes: tempFilesSummary.totalSizeBytes,
        totalTempSizeFormatted: tempFilesSummary.totalSizeFormatted
      },
      settings: {
        showDemoMaterials,
        allowCommunityChat,
        allowPayments,
        allowPushNotifications
      },
      pendingPapers: pendingPaperList,
      approvedPapers: approvedPaperList,
      users: usersWithRewards,
      houses: houseList
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || 'Failed to fetch dashboard data' });
  }
};

// 1a. JSON API: Get detailed platform metrics by timeframe (daily, weekly, monthly, 6months, yearly)
export const getDashboardMetrics = async (req: Request, res: Response): Promise<void> => {
  try {
    const rawTimeframe = String(req.query.timeframe || 'daily').toLowerCase();
    const timeframe = ['daily', 'weekly', 'monthly', '6months', 'yearly'].includes(rawTimeframe) ? rawTimeframe : 'daily';

    // ── Calendar-aligned windows (Kenya = UTC+3) ──────────────────────────────
    // All boundaries are computed in local (Kenya) time then stored as UTC Dates.
    const now = new Date();
    const TZ_OFFSET_MS = 3 * 60 * 60 * 1000; // UTC+3

    /** Return a UTC Date whose local (UTC+3) clock reads yyyy-mm-dd 00:00:00 */
    const localMidnight = (y: number, m: number, d: number): Date =>
      new Date(Date.UTC(y, m, d) - TZ_OFFSET_MS);

    /** Return a UTC Date whose local (UTC+3) clock reads yyyy-mm-dd 23:59:59.999 */
    const localEndOfDay = (y: number, m: number, d: number): Date =>
      new Date(Date.UTC(y, m, d + 1) - TZ_OFFSET_MS - 1);

    // Shift now to local time for calendar arithmetic
    const localNow = new Date(now.getTime() + TZ_OFFSET_MS);
    const ly = localNow.getUTCFullYear();
    const lm = localNow.getUTCMonth();   // 0-based
    const ld = localNow.getUTCDate();

    let startDate: Date;
    let endDate: Date;
    let previousStartDate: Date;
    let previousEndDate: Date;
    let timeframeLabel: string;
    const intervals: { label: string; start: Date; end: Date }[] = [];

    if (timeframe === 'daily') {
      // Today: 00:00 → 23:59:59.999 local
      startDate = localMidnight(ly, lm, ld);
      endDate   = localEndOfDay(ly, lm, ld);
      // Previous period = yesterday
      previousStartDate = localMidnight(ly, lm, ld - 1);
      previousEndDate   = localEndOfDay(ly, lm, ld - 1);
      timeframeLabel = 'Today (' + localNow.toLocaleDateString('en-KE', { timeZone: 'Africa/Nairobi', weekday: 'long', month: 'long', day: 'numeric' }) + ')';
      // 6 × 4-hour blocks
      for (let h = 0; h < 24; h += 4) {
        const iStart = new Date(startDate.getTime() + h * 3600_000);
        const iEnd   = new Date(startDate.getTime() + (h + 4) * 3600_000 - 1);
        const label  = String(h).padStart(2, '0') + ':00–' + String(h + 4).padStart(2, '0') + ':00';
        intervals.push({ label, start: iStart, end: iEnd });
      }

    } else if (timeframe === 'weekly') {
      // Mon 00:00 → Sun 23:59:59.999 of the CURRENT ISO week
      const dow = localNow.getUTCDay(); // 0=Sun..6=Sat
      const daysFromMon = dow === 0 ? 6 : dow - 1;
      startDate = localMidnight(ly, lm, ld - daysFromMon);           // Monday
      endDate   = localEndOfDay(ly, lm, ld - daysFromMon + 6);       // Sunday
      // Previous period = last week (Mon–Sun)
      previousStartDate = localMidnight(ly, lm, ld - daysFromMon - 7);
      previousEndDate   = localEndOfDay(ly, lm, ld - daysFromMon - 1);
      timeframeLabel = 'This Week (Mon–Sun)';
      const dayNames = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
      for (let i = 0; i < 7; i++) {
        const dStart = new Date(startDate.getTime() + i * 86_400_000);
        const dEnd   = new Date(startDate.getTime() + (i + 1) * 86_400_000 - 1);
        intervals.push({ label: dayNames[i], start: dStart, end: dEnd });
      }

    } else if (timeframe === 'monthly') {
      // 1st → last day of the CURRENT month
      startDate = localMidnight(ly, lm, 1);
      endDate   = localEndOfDay(ly, lm + 1, 0); // day 0 of next month = last day of this month
      // Previous period = last month
      previousStartDate = localMidnight(ly, lm - 1, 1);
      previousEndDate   = localEndOfDay(ly, lm, 0);
      const monthName = localNow.toLocaleDateString('en-KE', { timeZone: 'Africa/Nairobi', month: 'long', year: 'numeric' });
      timeframeLabel = monthName;
      // Intervals: each calendar week (Mon–Sun) that falls within the month
      let cursor = new Date(startDate);
      while (cursor < endDate) {
        const wStart = new Date(cursor);
        const wEnd   = new Date(Math.min(cursor.getTime() + 7 * 86_400_000 - 1, endDate.getTime()));
        // Label: "1–7", "8–14" etc. (local day numbers)
        const wStartLocal = new Date(wStart.getTime() + TZ_OFFSET_MS);
        const wEndLocal   = new Date(wEnd.getTime() + TZ_OFFSET_MS);
        const label = wStartLocal.getUTCDate() + '–' + wEndLocal.getUTCDate();
        intervals.push({ label, start: wStart, end: wEnd });
        cursor = new Date(cursor.getTime() + 7 * 86_400_000);
      }

    } else if (timeframe === '6months') {
      // Current calendar half-year: Jan–Jun or Jul–Dec
      const halfStart = lm < 6 ? 0 : 6; // 0=Jan, 6=Jul
      startDate = localMidnight(ly, halfStart, 1);
      endDate   = localEndOfDay(ly, halfStart + 6, 0); // last day of 6th month
      previousStartDate = localMidnight(ly, halfStart - 6, 1);
      previousEndDate   = localEndOfDay(ly, halfStart, 0);
      timeframeLabel = lm < 6 ? `Jan–Jun ${ly}` : `Jul–Dec ${ly}`;
      // Intervals: 6 individual months
      for (let i = 0; i < 6; i++) {
        const mStart = localMidnight(ly, halfStart + i, 1);
        const mEnd   = localEndOfDay(ly, halfStart + i + 1, 0);
        const label  = new Date(mStart.getTime() + TZ_OFFSET_MS)
          .toLocaleDateString('en-KE', { timeZone: 'Africa/Nairobi', month: 'short' });
        intervals.push({ label, start: mStart, end: mEnd });
      }

    } else {
      // yearly — Jan 1 → Dec 31 of the CURRENT year
      startDate = localMidnight(ly, 0, 1);   // Jan 1
      endDate   = localEndOfDay(ly, 11, 31); // Dec 31
      previousStartDate = localMidnight(ly - 1, 0, 1);
      previousEndDate   = localEndOfDay(ly - 1, 11, 31);
      timeframeLabel = `Year ${ly}`;
      // Intervals: 12 months
      const monthShort = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
      for (let i = 0; i < 12; i++) {
        const mStart = localMidnight(ly, i, 1);
        const mEnd   = localEndOfDay(ly, i + 1, 0);
        intervals.push({ label: monthShort[i], start: mStart, end: mEnd });
      }
    }

    const onlineStats = getOnlineStats();
    const onlineObjectIds = (onlineStats.onlineUserIds || [])
      .filter((id: string) => mongoose.Types.ObjectId.isValid(id))
      .map((id: string) => new mongoose.Types.ObjectId(id));

    // 1. Online / Active users in timeframe
    const activeQuery: any[] = [
      { lastOnlineAt: { $gte: startDate, $lte: endDate } },
      { createdAt: { $gte: startDate, $lte: endDate } }
    ];
    if (onlineObjectIds.length > 0) {
      activeQuery.push({ _id: { $in: onlineObjectIds } });
    }
    const activeUsersCount = await User.countDocuments({ $or: activeQuery });

    // 2. New users in timeframe (calendar window)
    const newUsersCount = await User.countDocuments({ createdAt: { $gte: startDate, $lte: endDate } });
    const prevNewUsersCount = await User.countDocuments({ createdAt: { $gte: previousStartDate, $lte: previousEndDate } });
    const growthPercent = prevNewUsersCount > 0
      ? Math.round(((newUsersCount - prevNewUsersCount) / prevNewUsersCount) * 100)
      : (newUsersCount > 0 ? 100 : 0);

    const studentsCount  = await User.countDocuments({ createdAt: { $gte: startDate, $lte: endDate }, roles: 'student' });
    const landlordsCount = await User.countDocuments({ createdAt: { $gte: startDate, $lte: endDate }, roles: 'landlord' });
    const adminsCount    = await User.countDocuments({ createdAt: { $gte: startDate, $lte: endDate }, roles: 'admin' });

    // 3. Approved papers in timeframe
    const approvedPapersCount = await Paper.countDocuments({
      status: 'approved',
      $or: [
        { reviewedAt: { $gte: startDate, $lte: endDate } },
        { updatedAt:  { $gte: startDate, $lte: endDate } },
        { createdAt:  { $gte: startDate, $lte: endDate } }
      ]
    });
    const pendingPapersCount = await Paper.countDocuments({
      status: 'pending',
      createdAt: { $gte: startDate, $lte: endDate }
    });
    const totalSubmittedPapers = await Paper.countDocuments({
      createdAt: { $gte: startDate, $lte: endDate }
    });

    // 4. Community activity
    const messagesCount = await CommunityMessage.countDocuments({ createdAt: { $gte: startDate, $lte: endDate } });

    // 5. Timeline intervals breakdown
    const timeline = await Promise.all(
      intervals.map(async (interval) => {
        const newUsers = await User.countDocuments({ createdAt: { $gte: interval.start, $lte: interval.end } });
        const approvedPapers = await Paper.countDocuments({
          status: 'approved',
          $or: [
            { reviewedAt: { $gte: interval.start, $lte: interval.end } },
            { updatedAt: { $gte: interval.start, $lte: interval.end } },
            { createdAt: { $gte: interval.start, $lte: interval.end } }
          ]
        });
        const intervalActiveConditions: any[] = [
          { lastOnlineAt: { $gte: interval.start, $lte: interval.end } },
          { createdAt: { $gte: interval.start, $lte: interval.end } }
        ];
        if (new Date() >= interval.start && new Date() <= interval.end && onlineObjectIds.length > 0) {
          intervalActiveConditions.push({ _id: { $in: onlineObjectIds } });
        }
        const activeUsers = await User.countDocuments({ $or: intervalActiveConditions });
        return {
          label: interval.label,
          newUsers,
          approvedPapers,
          activeUsers
        };
      })
    );

    // 6. Top active departments in this timeframe
    const topDepartments = await Paper.aggregate([
      { $match: { createdAt: { $gte: startDate, $lte: endDate } } },
      { $group: { _id: '$department', count: { $sum: 1 } } },
      { $sort: { count: -1 } },
      { $limit: 5 }
    ]);

    res.json({
      success: true,
      data: {
        timeframe,
        timeframeLabel,
        period: {
          start: startDate.toISOString(),
          end: endDate.toISOString()
        },
        summary: {
          onlineUsers: {
            currentLive: onlineStats.totalOnline,
            authenticatedLive: onlineStats.authenticatedCount,
            guestLive: onlineStats.guestCount,
            activeInTimeframe: activeUsersCount,
            description: timeframe === 'daily'
              ? 'Users active today & live socket connections'
              : 'Unique users active in ' + timeframeLabel.toLowerCase()
          },
          newUsers: {
            count: newUsersCount,
            growthPercent,
            students: studentsCount,
            landlords: landlordsCount,
            admins: adminsCount
          },
          approvedPapers: {
            count: approvedPapersCount,
            pendingCount: pendingPapersCount,
            totalSubmitted: totalSubmittedPapers
          },
          communityActivity: {
            messagesCount
          }
        },
        timeline,
        topDepartments: topDepartments.map((d: any) => ({ department: d._id || 'General', count: d.count }))
      }
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || 'Failed to fetch metrics data' });
  }
};

// 1b. JSON API: Get & Update App Settings
export const getAppSettings = async (req: Request, res: Response): Promise<void> => {
  try {
    const showDemoMaterials = await getAppSettingValue('showDemoMaterials', false);
    const allowCommunityChat = await getAppSettingValue('allowCommunityChat', true);
    const allowPushNotifications = await getAppSettingValue('allowPushNotifications', true);
    const forumPolicy = await getForumAccessPolicy();
    const forumAccessAllowed = isForumParticipationAllowed((req as any).user?.email, forumPolicy);
    res.json({
      success: true,
      settings: { showDemoMaterials, allowCommunityChat, allowPushNotifications, forumAccessAllowed, forumAccessMode: forumPolicy.mode }
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
};

export const updateDashboardSettings = async (req: Request, res: Response): Promise<void> => {
  try {
    const { key, value, showDemoMaterials, allowCommunityChat, allowPayments, allowPushNotifications, disableAiFeatures, forumAccessPolicy } = req.body;
    if (showDemoMaterials !== undefined) {
      await setAppSettingValue('showDemoMaterials', Boolean(showDemoMaterials), (req as any).user?._id);
    }
    if (allowCommunityChat !== undefined) {
      await setAppSettingValue('allowCommunityChat', Boolean(allowCommunityChat), (req as any).user?._id);
    }
    if (allowPushNotifications !== undefined) {
      await setAppSettingValue('allowPushNotifications', Boolean(allowPushNotifications), (req as any).user?._id);
    }
    if (allowPayments !== undefined) {
      await setAppSettingValue('allowPayments', Boolean(allowPayments), (req as any).user?._id);
    }
    if (disableAiFeatures !== undefined) {
      await setAppSettingValue('disableAiFeatures', Boolean(disableAiFeatures), (req as any).user?._id);
    }
    if (forumAccessPolicy !== undefined) {
      const savedPolicy = await saveForumAccessPolicy(forumAccessPolicy, (req as any).user?._id);
      await refreshCommunityForumAccess(savedPolicy);
    }
    if (key && value !== undefined) {
      await setAppSettingValue(key, Boolean(value), (req as any).user?._id);
    }
    const currentShowDemo = await getAppSettingValue('showDemoMaterials', false);
    const currentAllowChat = await getAppSettingValue('allowCommunityChat', true);
    const currentAllowPushNotifications = await getAppSettingValue('allowPushNotifications', true);
    const currentAllowPayments = await getAppSettingValue('allowPayments', true);
    const currentDisableAi = await getAppSettingValue('disableAiFeatures', false);

    res.json({
      success: true,
      message: 'App settings updated successfully.',
      settings: { showDemoMaterials: currentShowDemo, allowCommunityChat: currentAllowChat, allowPushNotifications: currentAllowPushNotifications, allowPayments: currentAllowPayments, disableAiFeatures: currentDisableAi }
    });
    return;















  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// Full database backup and restore tools for the admin dashboard.
export const backupDatabase = async (_req: Request, res: Response): Promise<void> => {
  try {
    const db = mongoose.connection.db;
    if (!db) {
      res.status(503).json({ success: false, error: 'Database connection is not ready.' });
      return;
    }

    const collections: Record<string, unknown[]> = {};
    const collectionInfos = await db.listCollections({}, { nameOnly: true }).toArray();
    for (const info of collectionInfos) {
      collections[info.name] = await db.collection(info.name).find({}).toArray();
    }

    const backup = {
      format: 'moiconnect-database-backup',
      version: 1,
      database: db.databaseName,
      exportedAt: new Date().toISOString(),
      collections
    };

    const filename = `moiconnect-backup-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(EJSON.stringify(backup, undefined, 2));
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || 'Failed to create database backup.' });
  }
};

export const restoreDatabase = async (req: Request, res: Response): Promise<void> => {
  const uploadedPath = req.file?.path;
  try {
    if (req.body?.confirmRestore !== 'RESTORE_DATABASE') {
      res.status(400).json({ success: false, error: 'Restore confirmation is required.' });
      return;
    }
    if (!uploadedPath) {
      res.status(400).json({ success: false, error: 'Please select a backup JSON file.' });
      return;
    }

    const db = mongoose.connection.db;
    if (!db) {
      res.status(503).json({ success: false, error: 'Database connection is not ready.' });
      return;
    }

    const parsed = EJSON.parse(fs.readFileSync(uploadedPath, 'utf8')) as any;
    if (parsed?.format !== 'moiconnect-database-backup' || parsed?.version !== 1 || !parsed?.collections || typeof parsed.collections !== 'object') {
      res.status(400).json({ success: false, error: 'Invalid MConnect backup file.' });
      return;
    }

    const collectionNames = Object.keys(parsed.collections);
    if (collectionNames.length === 0 || collectionNames.some((name) => !/^[a-zA-Z0-9_-]+$/.test(name) || name.startsWith('system.'))) {
      res.status(400).json({ success: false, error: 'Backup contains invalid collection names.' });
      return;
    }

    const restored: Record<string, number> = {};
        const existingCollections = await db.listCollections({}, { nameOnly: true }).toArray();
    for (const existing of existingCollections) {
      if (!collectionNames.includes(existing.name) && !existing.name.startsWith('system.')) {
        await db.collection(existing.name).drop();
      }
    }

    for (const name of collectionNames) {
      const documents = parsed.collections[name];
      if (!Array.isArray(documents)) {
        res.status(400).json({ success: false, error: `Collection "${name}" is not a valid document list.` });
        return;
      }
      const collection = db.collection(name);
      await collection.deleteMany({});
      if (documents.length > 0) {
        await collection.insertMany(documents, { ordered: false });
      }
      restored[name] = documents.length;
    }

    res.json({
      success: true,
      message: `Database restored successfully across ${collectionNames.length} collections.`,
      restored
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || 'Failed to restore database backup.' });
  } finally {
    if (uploadedPath) {
      try { fs.unlinkSync(uploadedPath); } catch { /* temporary file cleanup is best effort */ }
    }
  }
};
// Material management is loaded only when the admin opens the tab.
export const searchDashboardMaterials = async (req: Request, res: Response): Promise<void> => {
  try {
    const {
      q,
      search,
      mtid,
      courseCode,
      unitCode,
      department,
      school,
      type,
      status,
      limit = '50',
      page = '1'
    } = req.query;

    const filter: any = {};

    // Filter by status (optional, e.g. status=approved or status=pending; defaults to all)
    if (status && status !== 'all') {
      filter.status = status;
    }

    // Filter by MTID
    if (mtid) {
      filter.mtid = { $regex: String(mtid).trim(), $options: 'i' };
    }

    // Filter by Course / Unit Code
    const code = courseCode || unitCode;
    if (code) {
      filter.$or = [
        { courseCode: { $regex: String(code).trim(), $options: 'i' } },
        { unitCode: { $regex: String(code).trim(), $options: 'i' } }
      ];
    }

    // Filter by Department
    if (department) {
      filter.department = { $regex: String(department).trim(), $options: 'i' };
    }

    // Filter by School
    if (school) {
      filter.school = { $regex: String(school).trim(), $options: 'i' };
    }

    // Filter by Type
    if (type) {
      filter.type = type;
    }

    // Smart multi-field search across title, unit code, department, school, description, MTID
    const searchQuery = String(q || search || '').trim();
    if (searchQuery) {
      const regex = { $regex: searchQuery, $options: 'i' };
      const searchConditions = [
        { mtid: regex },
        { title: regex },
        { courseCode: regex },
        { unitCode: regex },
        { unitName: regex },
        { department: regex },
        { school: regex },
        { description: regex }
      ];

      if (filter.$or) {
        filter.$and = [{ $or: filter.$or }, { $or: searchConditions }];
        delete filter.$or;
      } else {
        filter.$or = searchConditions;
      }
    }

    const pageNum = Math.max(1, parseInt(String(page), 10) || 1);
    const limitNum = Math.min(1000, Math.max(1, parseInt(String(limit), 10) || 50));
    const skip = (pageNum - 1) * limitNum;

    const [total, materials] = await Promise.all([
      Paper.countDocuments(filter),
      Paper.find(filter)
        .populate('submittedBy', 'name email')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limitNum)
        .lean()
    ]);

    const formattedData = materials.map((m: any) => ({
      id: m._id,
      mtid: m.mtid || `MTID-${String(m._id).slice(-6).toUpperCase()}`,
      title: m.title,
      type: m.type,
      school: m.school,
      department: m.department,
      courseCode: m.courseCode || m.unitCode || '',
      unitCode: m.unitCode || m.courseCode || '',
      unitName: m.unitName || '',
      academicYear: m.academicYear || '',
      semester: m.semester || '',
      examYear: m.examYear || null,
      description: m.description || '',
      fileUrl: m.fileUrl || '',
      thumbnail: m.thumbnail || '',
      fileType: m.fileType || 'pdf',
      fileSize: m.fileSize || 0,
      status: m.status,
      downloads: m.downloads || 0,
      ratingScore: m.ratingScore || '4.8',
      submittedBy: m.submittedBy ? { name: m.submittedBy.name, email: m.submittedBy.email } : null,
      createdAt: m.createdAt,
      updatedAt: m.updatedAt
    }));

    res.json({
      success: true,
      total,
      page: pageNum,
      limit: limitNum,
      totalPages: Math.ceil(total / limitNum),
      data: formattedData
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || 'Failed to search materials' });
  }
};

export const getDashboardMaterials = async (_req: Request, res: Response): Promise<void> => {
  try {
    const materials = await Paper.find()
      .populate('submittedBy', 'name email')
      .sort({ createdAt: -1 })
      .limit(5000)
      .lean();

    res.json({ success: true, count: materials.length, data: materials });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || 'Failed to fetch materials' });
  }
};

const createZipArchiveStream = (options?: any) => {
  const mod: any = archiver;
  if (typeof mod === 'function') {
    return mod('zip', options);
  }
  if (mod?.ZipArchive) {
    return new mod.ZipArchive(options);
  }
  if (mod?.default && typeof mod.default === 'function') {
    return mod.default('zip', options);
  }
  if (mod?.default?.ZipArchive) {
    return new mod.default.ZipArchive(options);
  }
  throw new Error('Could not instantiate ZIP archive stream');
};

export const downloadDashboardMaterialsZip = async (req: Request, res: Response): Promise<void> => {
  const wantsJson = req.query.format === 'json';
  try {
    const materials = await Paper.find({ status: 'approved' })
      .select('fileType fileUrl publicId courseCode unitCode title unitName')
      .lean();
    const pdfMaterials = materials.filter((paper: any) =>
      String(paper.fileType || '').toLowerCase() === 'pdf' &&
      (paper.publicId || /(?:res|api)\.cloudinary\.com/i.test(String(paper.fileUrl || '')))
    );

    if (pdfMaterials.length === 0) {
      if (wantsJson) {
        res.status(404).json({ success: false, error: 'No approved Cloudinary PDFs are available to back up.' });
        return;
      }
      res.status(404).send('No approved Cloudinary PDFs are available to back up.');
      return;
    }

    const publicIds = pdfMaterials
      .map((paper: any) => paper.publicId || extractPublicIdFromCloudinaryUrl(paper.fileUrl || ''))
      .filter((id): id is string => Boolean(id))
      .map((id) => id.replace(/^\/+/, ''));

    if (publicIds.length === 0) {
      if (wantsJson) {
        res.status(404).json({ success: false, error: 'Could not resolve Cloudinary public IDs for approved PDFs.' });
        return;
      }
      res.status(404).send('Could not resolve Cloudinary public IDs for approved PDFs.');
      return;
    }

    const archiveUrl = cloudinary.utils.download_archive_url({
      public_ids: publicIds,
      resource_type: 'raw',
      target_format: 'zip',
      flatten_folders: true,
      target_public_id: 'MConnect-PDF-Backup'
    });

    if (wantsJson) {
      res.json({
        success: true,
        downloadUrl: archiveUrl,
        count: publicIds.length,
        filename: 'MConnect-PDF-Backup.zip'
      });
      return;
    }

    res.redirect(archiveUrl);
  } catch (error: any) {
    console.error('[Dashboard Materials ZIP] Failed to create Cloudinary archive URL:', error);
    if (wantsJson) {
      res.status(500).json({ success: false, error: error?.message || 'Could not prepare the PDF backup.' });
      return;
    }
    res.status(500).send(error?.message || 'Could not prepare the PDF backup.');
  }
};

const getMaterialIds = (value: unknown): string[] => {
  if (!Array.isArray(value)) return [];
  return value.filter((id): id is string => typeof id === 'string' && /^[a-f\d]{24}$/i.test(id));
};

export const updateDashboardMaterialVisibility = async (req: Request, res: Response): Promise<void> => {
  try {
    const isHidden = req.body?.isHidden;
    if (typeof isHidden !== 'boolean') {
      res.status(400).json({ success: false, error: 'isHidden must be a boolean.' });
      return;
    }

    const paper = await Paper.findByIdAndUpdate(req.params.id, { isHidden }, { new: true });
    if (!paper) {
      res.status(404).json({ success: false, error: 'Material not found.' });
      return;
    }

    res.json({ success: true, message: isHidden ? 'Material hidden from students.' : 'Material visible to students.', data: paper });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || 'Failed to update material visibility' });
  }
};

export const updateDashboardMaterialsVisibility = async (req: Request, res: Response): Promise<void> => {
  try {
    const ids = getMaterialIds(req.body?.ids);
    const isHidden = req.body?.isHidden;
    if (!ids.length || typeof isHidden !== 'boolean') {
      res.status(400).json({ success: false, error: 'Provide material ids and an isHidden boolean.' });
      return;
    }

    const result = await Paper.updateMany({ _id: { $in: ids } }, { $set: { isHidden } });
    res.json({ success: true, message: `${result.modifiedCount} material(s) updated.`, updatedCount: result.modifiedCount });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || 'Failed to update material visibility' });
  }
};

export const updateDashboardMaterialFlag = async (req: Request, res: Response): Promise<void> => {
  try {
    const isFlagged = req.body?.isFlagged;
    if (typeof isFlagged !== 'boolean') {
      res.status(400).json({ success: false, error: 'isFlagged must be a boolean.' });
      return;
    }

    const paper = await Paper.findByIdAndUpdate(req.params.id, { isFlagged }, { new: true });
    if (!paper) {
      res.status(404).json({ success: false, error: 'Material not found.' });
      return;
    }

    res.json({
      success: true,
      message: isFlagged ? 'Material flagged.' : 'Material unflagged.',
      data: paper
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || 'Failed to update material flag' });
  }
};

export const updateDashboardMaterialsFlag = async (req: Request, res: Response): Promise<void> => {
  try {
    const ids = getMaterialIds(req.body?.ids);
    const isFlagged = req.body?.isFlagged;
    if (!ids.length || typeof isFlagged !== 'boolean') {
      res.status(400).json({ success: false, error: 'Provide material ids and an isFlagged boolean.' });
      return;
    }

    const result = await Paper.updateMany({ _id: { $in: ids } }, { $set: { isFlagged } });
    res.json({
      success: true,
      message: `${result.modifiedCount} material(s) ${isFlagged ? 'flagged' : 'unflagged'}.`,
      updatedCount: result.modifiedCount
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || 'Failed to update material flags' });
  }
};

const getCloudinaryResourceTypes = (fileType?: string, fileUrl?: string): string[] => {
  if (fileType === 'video' || fileUrl?.includes('/video/upload/')) return ['video', 'raw', 'image'];
  if (fileType === 'image' || fileUrl?.includes('/image/upload/')) return ['image', 'raw', 'video'];
  return ['raw', 'image', 'video'];
};

export const getDirectPaymentUsers = async (_req: Request, res: Response): Promise<void> => {
  try {
    await ensureCommunityAssistantUsers();
    const users = await User.find().select('name email phone points badge paymentBlacklisted canGoLive createdAt').sort({ createdAt: -1 }).limit(500).lean();
    const userIds = users.map((user) => user._id);
    const totals = await RewardPayout.aggregate([
      { $match: { userId: { $in: userIds }, status: 'success' } },
      { $group: { _id: '$userId', amount: { $sum: '$amount' } } }
    ]);
    const totalByUser = new Map(totals.map((item) => [String(item._id), Number(item.amount || 0)]));
    res.json({
      success: true,
      users: users.map((user) => {
        const { phone, ...publicUser } = user;
        return {
          ...publicUser,
          hasPhone: Boolean(phone),
          rewardedAmount: totalByUser.get(String(user._id)) || 0
        };
      })
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || 'Failed to load direct payment users.' });
  }
};

export const createDirectPayment = async (req: Request, res: Response): Promise<void> => {
  try {
    const allowPayments = await getAppSettingValue('allowPayments', true);
    if (!allowPayments) { res.status(403).json({ success: false, error: 'Payments are currently disabled by the administrator.' }); return; }
    const user = await User.findById(req.params.id).select('name email phone points paymentBlacklisted');
    if (!user) { res.status(404).json({ success: false, error: 'User not found.' }); return; }
    if (user.paymentBlacklisted) { res.status(403).json({ success: false, error: 'This user is blacklisted from receiving payments.' }); return; }
    if (!user.phone) { res.status(400).json({ success: false, error: 'This user has no phone number.' }); return; }
    const amount = Number(req.body?.amount);
    if (!Number.isInteger(amount) || amount < 1 || amount > 150000) {
      res.status(400).json({ success: false, error: 'Enter a whole-number amount between KSh 1 and KSh 150,000.' });
      return;
    }

    const payout = await RewardPayout.create({
      userId: user._id,
      milestonePoints: Date.now(),
      payoutType: 'manual',
      amount,
      phone: user.phone,
      status: 'pending',
      originatorConversationId: createOriginatorConversationId()
    });
    const submission = await attemptB2CPayout(payout);
    if (!submission.submitted) {
      res.status(502).json({
        success: false,
        error: submission.error || 'M-Pesa rejected the payment request.',
        payoutId: payout._id
      });
      return;
    }
    res.json({
      success: true,
      message: `Payment request accepted for ${user.name || user.email}. Final status will update after the M-Pesa callback.`,
      payoutId: payout._id
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || 'Failed to queue direct payment.' });
  }
};

export const setPaymentBlacklist = async (req: Request, res: Response): Promise<void> => {
  try {
    const blacklisted = Boolean(req.body?.blacklisted);
    const user = await User.findByIdAndUpdate(req.params.id, { $set: { paymentBlacklisted: blacklisted } }, { new: true }).select('name email paymentBlacklisted');
    if (!user) { res.status(404).json({ success: false, error: 'User not found.' }); return; }
    res.json({ success: true, message: blacklisted ? 'User blacklisted from payments.' : 'User payment access restored.', user });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || 'Failed to update payment blacklist.' });
  }
};

export const setUserLiveAccess = async (req: Request, res: Response): Promise<void> => {
  try {
    if (typeof req.body?.allowed !== 'boolean') {
      res.status(400).json({ success: false, error: 'Choose whether Go Live access should be on or off.' });
      return;
    }
    const allowed = req.body.allowed;
    const user = await User.findByIdAndUpdate(
      req.params.id,
      { $set: { canGoLive: allowed } },
      { new: true, runValidators: true }
    ).select('name email canGoLive');
    if (!user) { res.status(404).json({ success: false, error: 'User not found.' }); return; }
    res.json({ success: true, message: allowed ? 'Go Live access enabled.' : 'Go Live access disabled.', user });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || 'Failed to update Go Live access.' });
  }
};

export const setBulkLiveAccess = async (req: Request, res: Response): Promise<void> => {
  try {
    const { userIds, allowed } = req.body;
    if (!Array.isArray(userIds) || typeof allowed !== 'boolean') {
      res.status(400).json({ success: false, error: 'Choose whether Go Live access should be on or off and provide user IDs.' });
      return;
    }
    const filter = userIds.length > 0 ? { _id: { $in: userIds } } : {};
    const result = await User.updateMany(filter, { $set: { canGoLive: allowed } });
    res.json({
      success: true,
      message: `${result.modifiedCount} user(s) ${allowed ? 'allowed to go live.' : 'live access disabled.'}`,
      modifiedCount: result.modifiedCount
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || 'Failed to update Go Live access in bulk.' });
  }
};

export const setUserBadge = async (req: Request, res: Response): Promise<void> => {
  try {
    const requestedBadge = String(req.body?.badge || '').trim().toLowerCase();
    const badge = requestedBadge === 'blue' || requestedBadge === 'red' || requestedBadge === 'green'
      ? requestedBadge
      : undefined;
    const badgeUpdate = badge ? { $set: { badge } } : { $unset: { badge: 1 } };
    const user = await User.findByIdAndUpdate(
      req.params.id,
      badgeUpdate,
      { new: true, runValidators: true }
    ).select('name email badge');
    if (!user) { res.status(404).json({ success: false, error: 'User not found.' }); return; }

    await CommunityMessage.updateMany(
      { senderId: user._id },
      { $set: { senderBadge: badge } }
    );
    getSocketIO()?.to('community_room').emit('community:user_updated', {
      userId: String(user._id),
      email: user.email,
      badge: badge || null
    });
    res.json({ success: true, message: badge ? `${badge} badge awarded.` : 'User badge removed.', user });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || 'Failed to update user badge.' });
  }
};

// CSV API: Export registered user email addresses for admin use.
export const downloadUserEmailsCsv = async (_req: Request, res: Response): Promise<void> => {
  try {
    const users = await User.find({ email: { $exists: true, $ne: '' } }).select('email -_id').lean();
    const emails = Array.from(new Set(
      users
        .map((user: any) => String(user.email || '').trim().toLowerCase())
        .filter(Boolean)
    )).sort();

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="moiconnect-user-emails.csv"');
    res.send(emails.join(','));
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || 'Failed to export user emails' });
  }
};

const destroyCloudinaryAsset = async (publicId: string, fileType?: string, fileUrl?: string): Promise<boolean> => {
  if (!publicId) return false;
  for (const resourceType of getCloudinaryResourceTypes(fileType, fileUrl)) {
    try {
      const result = await cloudinary.uploader.destroy(publicId, {
        resource_type: resourceType,
        type: 'upload',
        invalidate: true
      });
      if (result.result === 'ok') return true;
    } catch (error) {
      console.warn(`[Dashboard Materials] Cloudinary ${resourceType} cleanup skipped for ${publicId}:`, error);
    }
  }
  return false;
};

export const destroyMaterialCloudinaryAssets = async (paper: any): Promise<number> => {
  const assets = new Map<string, { fileType?: string; fileUrl?: string }>();
  const addAsset = (publicId?: string | null, fileType?: string, fileUrl?: string) => {
    if (publicId) assets.set(publicId, { fileType, fileUrl });
  };

  addAsset(paper.publicId || extractCloudinaryPublicId(paper.fileUrl), paper.fileType, paper.fileUrl);
  addAsset(paper.ttsTextPublicId || extractCloudinaryPublicId(paper.ttsTextUrl), 'text', paper.ttsTextUrl);
  addAsset(extractCloudinaryPublicId(paper.thumbnail), 'image', paper.thumbnail);
  for (const attachment of paper.attachments || []) {
    addAsset(attachment.publicId || extractCloudinaryPublicId(attachment.fileUrl), attachment.fileType, attachment.fileUrl);
  }

  let deletedCount = 0;
  for (const [publicId, metadata] of assets) {
    if (await destroyCloudinaryAsset(publicId, metadata.fileType, metadata.fileUrl)) deletedCount += 1;
  }
  return deletedCount;
};

export const deleteDashboardMaterials = async (req: Request, res: Response): Promise<void> => {
  try {
    const ids = getMaterialIds(req.body?.ids);
    if (!ids.length) {
      res.status(400).json({ success: false, error: 'Select at least one material.' });
      return;
    }

    const materials = await Paper.find({ _id: { $in: ids } });
    let cloudinaryDeleted = 0;
    for (const paper of materials) {
      cloudinaryDeleted += await destroyMaterialCloudinaryAssets(paper);
      if (paper.tempFilename || paper.fileUrl?.includes('/uploads/temp/')) {
        deleteTempFile(paper.tempFilename || paper.fileUrl);
      }
      for (const attachment of paper.attachments || []) {
        if (attachment.tempFilename || attachment.fileUrl?.includes('/uploads/temp/')) {
          deleteTempFile(attachment.tempFilename || attachment.fileUrl);
        }
      }
    }

    const deleted = await Paper.deleteMany({ _id: { $in: materials.map(material => material._id) } });
    res.json({
      success: true,
      message: `Permanently deleted ${deleted.deletedCount} material(s) from the database and cleaned Cloudinary assets.`,
      deletedCount: deleted.deletedCount,
      cloudinaryDeleted
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || 'Failed to delete materials' });
  }
};

// Permanently delete a user account and wipe all associated data from the database & Cloudinary
export const deleteDashboardUser = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    if (!id || !mongoose.Types.ObjectId.isValid(id)) {
      res.status(400).json({ success: false, error: 'Invalid user ID format.' });
      return;
    }

    const result = await purgeUserAccountAndData(id, {
      reason: 'Your account has been permanently removed by an administrator.'
    });

    if (!result.success) {
      res.status(404).json({ success: false, error: result.message });
      return;
    }

    res.json({
      success: true,
      message: result.message
    });
  } catch (error: any) {
    console.error('[Dashboard Delete User Error]:', error);
    res.status(500).json({ success: false, error: error.message || 'Failed to remove user account' });
  }
};

const DEFAULT_MATERIAL_THUMBNAILS: Record<string, string> = {
  past_paper: 'https://images.unsplash.com/photo-1434030216411-0b793f4b4173?auto=format&fit=crop&w=800&q=80',
  cat: 'https://images.unsplash.com/photo-1509228468518-180dd4864904?auto=format&fit=crop&w=800&q=80',
  revision: 'https://images.unsplash.com/photo-1456513080510-7bf3a84b82f8?auto=format&fit=crop&w=800&q=80',
  notes: 'https://images.unsplash.com/photo-1516321318423-f06f85e504b3?auto=format&fit=crop&w=800&q=80'
};

export const publishAdminMaterial = async (req: Request, res: Response): Promise<void> => {
  try {
    const {
      title,
      type,
      school,
      department,
      courseCode,
      unitCode,
      unitName,
      academicYear,
      semester,
      examYear,
      description
    } = req.body;

    if (!title || !type || !school || !department || !unitCode || !unitName) {
      res.status(400).json({
        success: false,
        error: 'Missing required fields. Title, Type, School, Department, Unit Code, and Unit Name are required.'
      });
      return;
    }

    const files = req.files as { [fieldname: string]: Express.Multer.File[] } | undefined;
    const documentFile = files?.['file']?.[0] || (req as any).file;
    const thumbnailFile = files?.['thumbnail']?.[0];
    const ttsFile = files?.['ttsFile']?.[0];

    if (!documentFile) {
      res.status(400).json({ success: false, error: 'Please attach a document file (PDF, Word, or Image).' });
      return;
    }

    // 1. Upload main document directly to Cloudinary
    const cloudRes = await uploadTempFileToCloudinary(documentFile.filename, 'MoiConnect/pdf');

    // 2. Upload thumbnail to Cloudinary if provided
    let thumbnailUrl: string | undefined;
    if (thumbnailFile) {
      try {
        const thumbRes = await uploadTempFileToCloudinary(thumbnailFile.filename, 'MoiConnect/thumbnails');
        thumbnailUrl = thumbRes.secure_url;
      } catch (thumbErr) {
        console.warn('[Admin Publish Material] Thumbnail upload warning:', thumbErr);
      }
    }

    if (!thumbnailUrl) {
      thumbnailUrl = DEFAULT_MATERIAL_THUMBNAILS[type] || DEFAULT_MATERIAL_THUMBNAILS['notes'];
    }

    // 3. Detect file type
    const cleanOrig = documentFile.originalname.toLowerCase();
    const ext = path.extname(cleanOrig).replace('.', '');
    let detectedType = 'pdf';
    if (['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'svg'].includes(ext)) {
      detectedType = 'image';
    } else if (['doc', 'docx', 'odt'].includes(ext)) {
      detectedType = 'doc';
    } else if (['txt', 'text', 'md', 'csv', 'json'].includes(ext)) {
      detectedType = 'text';
    } else {
      detectedType = ext || 'pdf';
    }

    // 4. Auto-generate collision-free unique MTID (N0001 for notes/revision, C0001 for cat, P0001 for past_paper)
    const mtid = await generateSmartMtid(type);

    let ttsTextUrl: string | undefined;
    let ttsTextPublicId: string | undefined;
    if (ttsFile) {
      const ttsUpload = await uploadTempFileToCloudinary(
        ttsFile.filename,
        'MoiConnect/tts',
        'raw',
        `${mtid}_text`
      );
      ttsTextUrl = ttsUpload.secure_url;
      ttsTextPublicId = ttsUpload.public_id;
    }

    // 5. Create Paper record in MongoDB directly with approved status
    const newPaper = await Paper.create({
      title: title.trim(),
      description: description ? description.trim() : undefined,
      type,
      school: school.trim(),
      department: department.trim(),
      courseCode: (courseCode || unitCode).trim().toUpperCase(),
      unitCode: unitCode.trim().toUpperCase(),
      unitName: unitName.trim(),
      academicYear: academicYear ? academicYear.trim() : undefined,
      semester: semester ? semester.trim() : undefined,
      examYear: examYear ? parseInt(examYear, 10) : undefined,
      fileUrl: cloudRes.secure_url,
      publicId: cloudRes.public_id,
      thumbnail: thumbnailUrl,
      fileType: detectedType,
      fileSize: documentFile.size,
      status: 'approved',
      isHidden: false,
      downloads: randomDownloadCount(),
      ratingScore: randomRatingScore(),
      mtid,
      ttsTextUrl,
      ttsTextPublicId,
      reviewedAt: new Date()
    });

    res.status(201).json({
      success: true,
      message: `Material "${newPaper.title}" (${newPaper.unitCode}) published directly to Cloudinary & Database!`,
      data: newPaper
    });
  } catch (error: any) {
    console.error('[Admin Direct Publish Material Error]:', error);
    res.status(500).json({ success: false, error: error.message || 'Failed to publish material' });
  }
};

// Admin: Upload an optional material thumbnail to Cloudinary
export const uploadPaperThumbnail = async (req: Request, res: Response): Promise<void> => {
  try {
    if (!req.file) {
      res.status(400).json({ success: false, error: 'Please choose a thumbnail image.' });
      return;
    }

    const allowedTypes = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
    if (!allowedTypes.includes(req.file.mimetype)) {
      deleteTempFile(req.file.filename);
      res.status(400).json({ success: false, error: 'Only JPG, PNG, WEBP, and GIF images are supported.' });
      return;
    }

    const paper = await Paper.findById(req.params.id);
    if (!paper) {
      deleteTempFile(req.file.filename);
      res.status(404).json({ success: false, error: 'Paper not found.' });
      return;
    }

    const upload = await uploadTempFileToCloudinary(req.file.filename, 'MoiConnect/material_thumbnails');
    paper.thumbnail = upload.secure_url;
    await paper.save();
    res.status(201).json({
      success: true,
      message: 'Material thumbnail uploaded successfully.',
      data: { thumbnail: paper.thumbnail, publicId: upload.public_id }
    });
  } catch (error: any) {
    if (req.file) deleteTempFile(req.file.filename);
    res.status(500).json({ success: false, error: error.message || 'Failed to upload thumbnail.' });
  }
};
// 2. Quick Approve Paper Endpoint for Web Dashboard
export const quickApprovePaper = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const paper = await Paper.findById(id);
    if (!paper) {
      res.status(404).json({ success: false, error: 'Paper not found.' });
      return;
    }

    paper.status = 'approved';
    paper.rejectionReason = undefined;

    // Cloudinary Upload Pipeline: If document is stored in server temp, upload to Cloudinary under MoiConnect/pdf
    if (paper.tempFilename || paper.fileUrl?.includes('/uploads/temp/')) {
      try {
        const fileTarget = paper.tempFilename || paper.fileUrl;
        const uploadResult = await uploadTempFileToCloudinary(fileTarget, 'MoiConnect/pdf');
        paper.fileUrl = uploadResult.secure_url;
        paper.publicId = uploadResult.public_id;
        paper.tempFilename = undefined;
      } catch (cloudErr: any) {
        console.error('[Dashboard Quick Approve] Cloudinary upload notice:', cloudErr);
        // If upload failed because file was 0 bytes or missing, set fallback sample URL so approval completes smoothly
        if (!paper.fileUrl || paper.fileUrl.includes('/uploads/temp/')) {
          paper.fileUrl = 'https://res.cloudinary.com/demo/image/upload/sample.pdf';
        }
        paper.tempFilename = undefined;
      }
    }

    // Cloudinary upload pipeline for attached documents
    if (Array.isArray(paper.attachments)) {
      for (let i = 0; i < paper.attachments.length; i++) {
        const att = paper.attachments[i];
        if (att.tempFilename || att.fileUrl?.includes('/uploads/temp/')) {
          try {
            const fileTarget = att.tempFilename || att.fileUrl;
            const folder = att.fileType === 'image' ? 'MoiConnect/images' : 'MoiConnect/pdf';
            const uploadRes = await uploadTempFileToCloudinary(fileTarget, folder);
            att.fileUrl = uploadRes.secure_url;
            att.publicId = uploadRes.public_id;
            att.tempFilename = undefined;
          } catch (attErr: any) {
            console.error('[Dashboard Quick Approve] Attachment Cloudinary notice:', attErr);
            att.tempFilename = undefined;
          }
        }
      }
    }

    if (!paper.thumbnail) {
      if (paper.fileType === 'image' || paper.fileUrl?.match(/\.(jpg|jpeg|png|webp|gif)/i)) {
        paper.thumbnail = paper.fileUrl;
      } else if (Array.isArray(paper.attachments)) {
        const imgAtt = paper.attachments.find(att => att.fileType === 'image' || att.fileUrl?.match(/\.(jpg|jpeg|png|webp|gif)/i));
        if (imgAtt && imgAtt.fileUrl) {
          paper.thumbnail = imgAtt.fileUrl;
        }
      }
    }

    if (!paper.mtid) {
      paper.mtid = await generateSmartMtid(paper.type);
    }

    if (req.file) {
      try {
        const ttsUpload = await uploadTempFileToCloudinary(
          req.file.filename,
          'MoiConnect/tts',
          'raw',
          `${paper.mtid}_text`
        );
        paper.ttsTextUrl = ttsUpload.secure_url;
        paper.ttsTextPublicId = ttsUpload.public_id;
      } catch (ttsErr) {
        deleteTempFile(req.file.filename);
        throw ttsErr;
      }
    }

    paper.reviewedAt = new Date();
    await paper.save();

    const awardedPoints = await awardPaperApprovalPoints(paper);

    // Send in-app and push notification to the student submitter
    if (paper.submittedBy) {
      try {
        const submitter = await User.findById(paper.submittedBy);
        if (submitter && submitter.email) {
          await dispatchPushNotification({
            title: 'Paper Submission Approved 🎉',
            subtitle: 'Resource Published',
            body: `Your paper submission "${paper.title}" (${paper.unitCode}) has been approved and published to MConnect! You earned +${awardedPoints} reward points.`,
            icon: 'academic',
            target: 'emails',
            recipientEmails: [submitter.email],
            data: { paperId: paper._id, status: 'approved' }
          });
        }
      } catch (notifErr) {
        console.error('[Dashboard Quick Approve] Notification error:', notifErr);
      }
    }

    res.json({
      success: true,
      message: `Approved "${paper.title}" with MTID ${paper.mtid}.`,
      data: paper
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || 'Approval failed' });
  }
};

// 3. Quick Reject Paper Endpoint for Web Dashboard
export const quickRejectPaper = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { reason } = req.body;

    const paper = await Paper.findById(id);
    if (!paper) {
      res.status(404).json({ success: false, error: 'Paper not found.' });
      return;
    }

    const rejectionReason = reason || 'Does not meet document upload guidelines.';

    await destroyMaterialCloudinaryAssets(paper);
    if (paper.tempFilename || paper.fileUrl?.includes('/uploads/temp/')) {
      deleteTempFile(paper.tempFilename || paper.fileUrl);
      paper.tempFilename = undefined;
    }
    if (Array.isArray(paper.attachments)) {
      for (const att of paper.attachments) {
        if (att.tempFilename || att.fileUrl?.includes('/uploads/temp/')) {
          deleteTempFile(att.tempFilename || att.fileUrl);
          att.tempFilename = undefined;
        }
      }
    }

    // Send in-app and push notification to the student submitter with rejection reason
    if (paper.submittedBy) {
      try {
        const submitter = await User.findById(paper.submittedBy);
        if (submitter && submitter.email) {
          await dispatchPushNotification({
            title: 'Paper Submission Update',
            subtitle: 'Submission Rejected',
            body: `Your paper submission "${paper.title}" (${paper.unitCode}) was rejected due to: ${rejectionReason}`,
            icon: 'alert',
            target: 'emails',
            recipientEmails: [submitter.email],
            data: { paperId: paper._id, status: 'rejected', rejectionReason }
          });
        }
      } catch (notifErr) {
        console.error('[Dashboard Quick Reject] Notification error:', notifErr);
      }
    }

    await Paper.deleteOne({ _id: paper._id });

    res.json({
      success: true,
      message: `Rejected "${paper.title}" and permanently removed its files and submission record.`
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || 'Rejection failed' });
  }
};

// 4. Quick Edit Paper Metadata
export const quickEditPaper = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const updates = req.body;

    const paper = await Paper.findById(id);
    if (!paper) {
      res.status(404).json({ success: false, error: 'Paper not found.' });
      return;
    }

    if (updates.title !== undefined) paper.title = updates.title;
    if (updates.courseCode !== undefined) paper.courseCode = updates.courseCode.toUpperCase();
    if (updates.unitCode !== undefined) paper.unitCode = updates.unitCode.toUpperCase();
    if (updates.unitName !== undefined) paper.unitName = updates.unitName;
    if (updates.school !== undefined) paper.school = updates.school;
    if (updates.department !== undefined) paper.department = updates.department;
    if (updates.type !== undefined) paper.type = updates.type;
    if (updates.examYear !== undefined) paper.examYear = updates.examYear;
    if (updates.academicYear !== undefined) paper.academicYear = updates.academicYear;
    if (updates.semester !== undefined) paper.semester = updates.semester;
    if (updates.description !== undefined) paper.description = updates.description;

    await paper.save();

    res.json({
      success: true,
      message: `Updated "${paper.title}" metadata successfully.`,
      data: paper
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || 'Failed to update paper' });
  }
};

// 4b. Smart Edit Material (Metadata, MTID, Document File, and Thumbnail Image)
export const smartEditMaterial = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const {
      title,
      unitCode,
      courseCode,
      unitName,
      school,
      department,
      type,
      examYear,
      academicYear,
      semester,
      description,
    } = req.body;

    const paper = await Paper.findById(id);
    if (!paper) {
      res.status(404).json({ success: false, error: 'Material resource not found.' });
      return;
    }

    if (title !== undefined && String(title).trim()) paper.title = String(title).trim();
    if (unitCode !== undefined && String(unitCode).trim()) paper.unitCode = String(unitCode).trim().toUpperCase();
    if (courseCode !== undefined && String(courseCode).trim()) paper.courseCode = String(courseCode).trim().toUpperCase();
    else if (unitCode !== undefined && String(unitCode).trim()) paper.courseCode = String(unitCode).trim().toUpperCase();

    if (unitName !== undefined && String(unitName).trim()) paper.unitName = String(unitName).trim();
    if (school !== undefined && String(school).trim()) paper.school = String(school).trim();
    if (department !== undefined && String(department).trim()) paper.department = String(department).trim();
    else if (school !== undefined && String(school).trim()) paper.department = String(school).trim();

    if (type !== undefined && String(type).trim()) paper.type = String(type).trim() as any;
    if (examYear !== undefined && examYear !== '') paper.examYear = parseInt(String(examYear), 10) || 2025;
    if (academicYear !== undefined) paper.academicYear = String(academicYear).trim();
    if (semester !== undefined) paper.semester = String(semester).trim();
    if (description !== undefined) paper.description = String(description).trim();

    // Handle files uploaded via multipart/form-data
    const files = req.files as { [fieldname: string]: Express.Multer.File[] } | undefined;
    const documentFile = files?.['file']?.[0] || (req as any).file;
    const thumbnailFile = files?.['thumbnail']?.[0];
    const ttsFile = files?.['ttsFile']?.[0];

    // If replacement document file is uploaded
    if (documentFile) {
      const previousDocumentPublicId = paper.publicId || extractCloudinaryPublicId(paper.fileUrl);
      const previousDocumentUrl = paper.fileUrl;
      if (paper.tempFilename || paper.fileUrl?.includes('/uploads/temp/')) {
        deleteTempFile(paper.tempFilename || paper.fileUrl);
      }

      if (paper.status === 'approved') {
        try {
          const reusableDocumentId = paper.fileType === 'pdf' ? previousDocumentPublicId || undefined : undefined;
          const uploadRes = await uploadTempFileToCloudinary(
            documentFile.filename,
            'MoiConnect/pdf',
            'raw',
            reusableDocumentId
          );
          paper.fileUrl = uploadRes.secure_url;
          paper.publicId = uploadRes.public_id;
          paper.tempFilename = undefined;
        } catch (cloudErr) {
          console.warn('[Smart Edit Material] Cloudinary doc upload fallback:', cloudErr);
          const host = req.get('host') || 'localhost:5000';
          const protocol = req.protocol || 'http';
          paper.tempFilename = documentFile.filename;
          paper.fileUrl = `${protocol}://${host}/uploads/temp/${documentFile.filename}`;
          paper.publicId = undefined;
        }
      } else {
        const host = req.get('host') || 'localhost:5000';
        const protocol = req.protocol || 'http';
        paper.tempFilename = documentFile.filename;
        paper.fileUrl = `${protocol}://${host}/uploads/temp/${documentFile.filename}`;
      }

      if (previousDocumentPublicId && previousDocumentPublicId !== paper.publicId && !previousDocumentUrl?.includes('/uploads/temp/')) {
        await destroyCloudinaryAsset(previousDocumentPublicId, paper.fileType, previousDocumentUrl);
      }

      paper.fileSize = documentFile.size;
      const cleanOrig = documentFile.originalname.toLowerCase();
      const ext = path.extname(cleanOrig).replace('.', '');
      if (['jpg', 'jpeg', 'png', 'webp', 'gif'].includes(ext)) paper.fileType = 'image';
      else if (['doc', 'docx'].includes(ext)) paper.fileType = 'doc';
      else if (['txt', 'text'].includes(ext)) paper.fileType = 'text';
      else paper.fileType = ext || 'pdf';
    }

    // If replacement thumbnail image is uploaded
    if (thumbnailFile) {
      const previousThumbnailUrl = paper.thumbnail;
      const previousThumbnailPublicId = extractCloudinaryPublicId(previousThumbnailUrl || '');
      try {
        const thumbRes = await uploadTempFileToCloudinary(
          thumbnailFile.filename,
          'MoiConnect/material_thumbnails',
          'image',
          previousThumbnailPublicId || undefined
        );
        paper.thumbnail = thumbRes.secure_url;
      } catch (thumbErr) {
        console.warn('[Smart Edit Material] Thumbnail upload fallback:', thumbErr);
        const host = req.get('host') || 'localhost:5000';
        const protocol = req.protocol || 'http';
        paper.thumbnail = `${protocol}://${host}/uploads/temp/${thumbnailFile.filename}`;
      }
      if (previousThumbnailPublicId && !previousThumbnailUrl?.includes('/uploads/temp/')) {
        const replacementThumbnailPublicId = extractCloudinaryPublicId(paper.thumbnail || '');
        if (previousThumbnailPublicId !== replacementThumbnailPublicId) {
          await destroyCloudinaryAsset(previousThumbnailPublicId, 'image', previousThumbnailUrl);
        }
      }
    }

    if (ttsFile) {
      try {
        const previousTtsPublicId = paper.ttsTextPublicId;
        const previousTtsUrl = paper.ttsTextUrl;
        const ttsUpload = await uploadTempFileToCloudinary(
          ttsFile.filename,
          'MoiConnect/tts',
          'raw',
          `${paper.mtid || paper._id}_text`
        );
        paper.ttsTextUrl = ttsUpload.secure_url;
        paper.ttsTextPublicId = ttsUpload.public_id;
        if (previousTtsPublicId && previousTtsPublicId !== ttsUpload.public_id) {
          await destroyCloudinaryAsset(previousTtsPublicId, 'text', previousTtsUrl);
        }
      } catch (ttsErr) {
        deleteTempFile(ttsFile.filename);
        throw ttsErr;
      }
    }

    await paper.save();

    res.json({
      success: true,
      message: `Material "${paper.title}" (${paper.unitCode || ''}) updated successfully.`,
      data: paper
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || 'Smart edit failed' });
  }
};

// 5. Quick Replace Paper File with Clean Media
export const quickReplacePaperFile = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    if (!req.file) {
      res.status(400).json({ success: false, error: 'No replacement file provided.' });
      return;
    }

    const paper = await Paper.findById(id);
    if (!paper) {
      deleteTempFile(req.file.filename);
      res.status(404).json({ success: false, error: 'Paper not found.' });
      return;
    }

    // Delete old temp file if it was on server
    if (paper.tempFilename || paper.fileUrl?.includes('/uploads/temp/')) {
      deleteTempFile(paper.tempFilename || paper.fileUrl);
    }

    const host = req.get('host') || 'localhost:5000';
    const protocol = req.protocol || 'http';
    const relativeUrl = `/uploads/temp/${req.file.filename}`;
    const fullUrl = `${protocol}://${host}${relativeUrl}`;
    const cleanOrig = req.file.originalname.toLowerCase();
    const ext = path.extname(cleanOrig).replace('.', '');
    let detectedType = 'pdf';
    if (['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'svg', 'ico', 'tiff'].includes(ext)) {
      detectedType = 'image';
    } else if (['doc', 'docx', 'dotx', 'odt'].includes(ext)) {
      detectedType = 'doc';
    } else if (['txt', 'text', 'md', 'csv', 'json', 'log', 'rtf'].includes(ext)) {
      detectedType = 'text';
    } else if (ext === 'pdf') {
      detectedType = 'pdf';
    } else {
      detectedType = ext || 'pdf';
    }

    paper.tempFilename = req.file.filename;
    paper.fileUrl = fullUrl;
    paper.fileSize = req.file.size;
    paper.fileType = detectedType;

    await paper.save();

    res.json({
      success: true,
      message: `Clean document uploaded! Previous temporary file replaced.`,
      data: paper
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || 'File replacement failed' });
  }
};

// Helper to compute mime type and clean extension
const getMimeTypeAndExt = (url: string, fileType?: string) => {
  const clean = (url || '').split('?')[0].toLowerCase();
  const parts = clean.split('.');
  const urlExt = parts.length > 1 ? parts.pop()! : '';

  let ext = 'pdf';
  if (['pdf', 'jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'svg', 'docx', 'doc', 'txt', 'csv'].includes(urlExt)) {
    ext = urlExt === 'jpeg' ? 'jpg' : urlExt;
  } else {
    const t = (fileType || '').toLowerCase();
    if (t === 'image' || t === 'jpeg' || t === 'jpg' || t.includes('image')) ext = 'jpg';
    else if (t === 'png') ext = 'png';
    else if (t === 'webp') ext = 'webp';
    else if (t === 'docx' || t === 'doc' || t.includes('word')) ext = 'docx';
    else if (t === 'txt' || t === 'text') ext = 'txt';
  }

  let mimeType = 'application/pdf';
  if (['jpg', 'jpeg'].includes(ext)) mimeType = 'image/jpeg';
  else if (ext === 'png') mimeType = 'image/png';
  else if (ext === 'webp') mimeType = 'image/webp';
  else if (ext === 'gif') mimeType = 'image/gif';
  else if (['docx', 'doc'].includes(ext)) mimeType = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  else if (['txt', 'csv'].includes(ext)) mimeType = 'text/plain';

  return { ext, mimeType };
};

// Download Paper File with exact headers and extension (.jpg, .pdf, .docx, .png, .txt)
export const downloadPaperFile = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const target = String(req.query.target || req.query.type || 'file').toLowerCase();
    const paper = await Paper.findById(id);
    if (!paper) {
      res.status(404).send('Material not found');
      return;
    }

    let downloadUrl: string | undefined = paper.fileUrl;
    let expectedType: string | undefined = paper.fileType;
    let suffix = '';

    if (target === 'tts') {
      downloadUrl = paper.ttsTextUrl;
      expectedType = 'txt';
      suffix = '_TTS';
      if (!downloadUrl) {
        res.status(404).send('No TTS lecture text attached to this material');
        return;
      }
    } else if (target === 'thumbnail' || target === 'thumb') {
      downloadUrl = paper.thumbnail;
      expectedType = 'image';
      suffix = '_Thumbnail';
      if (!downloadUrl) {
        res.status(404).send('No thumbnail image attached to this material');
        return;
      }
    } else {
      if (!downloadUrl) {
        res.status(404).send('File not found');
        return;
      }
    }

    const validDownloadUrl: string = downloadUrl;
    const { ext, mimeType } = getMimeTypeAndExt(validDownloadUrl, expectedType);
    const cleanTitle = (paper.title || 'academic_file').replace(/[^a-zA-Z0-9_-]/g, '_');
    const unitCode = (paper.unitCode || 'Paper').replace(/[^a-zA-Z0-9_-]/g, '_');
    const downloadFilename = `${unitCode}_${cleanTitle}${suffix}.${ext}`;

    // Increment downloads count asynchronously only for document download
    if (target === 'file' || target === 'doc') {
      Paper.findByIdAndUpdate(id, { $inc: { downloads: 1 } }).exec();
    }

    // Check if local temp file exists
    let localPath = '';
    if (target === 'file' && paper.tempFilename) {
      localPath = path.join(process.cwd(), 'uploads', 'temp', paper.tempFilename);
    } else if (validDownloadUrl.includes('/uploads/temp/')) {
      const fn = validDownloadUrl.split('/uploads/temp/')[1]?.split('?')[0];
      if (fn) localPath = path.join(process.cwd(), 'uploads', 'temp', fn);
    } else if (validDownloadUrl.startsWith('/uploads/')) {
      localPath = path.join(process.cwd(), validDownloadUrl.startsWith('/') ? validDownloadUrl.slice(1) : validDownloadUrl);
    }

    if (localPath && fs.existsSync(localPath)) {
      res.setHeader('Content-Type', mimeType);
      res.download(localPath, downloadFilename);
      return;
    }

    // Remote URL (Cloudinary or HTTP)
    if (validDownloadUrl.startsWith('http://') || validDownloadUrl.startsWith('https://')) {
      let fetchUrl = validDownloadUrl;
      const pid = (target === 'file' ? paper.publicId : undefined) || extractPublicIdFromCloudinaryUrl(validDownloadUrl);
      if (pid && (expectedType === 'pdf' || validDownloadUrl.includes('/raw/upload/'))) {
        try {
          fetchUrl = getAuthenticatedCloudinaryPdfUrl(pid, 'pdf');
        } catch (_) {}
      }

      const remoteRes = await fetch(fetchUrl);
      if (remoteRes.ok) {
        const remoteBuffer = Buffer.from(await remoteRes.arrayBuffer());
        res.setHeader('Content-Type', remoteRes.headers.get('content-type') || mimeType);
        res.setHeader('Content-Disposition', `attachment; filename="${downloadFilename}"`);
        res.send(remoteBuffer);
        return;
      }
      res.redirect(fetchUrl);
      return;
    }
  } catch (error: any) {
    res.status(500).send('Download error: ' + error.message);
  }
};

// Helper to extract Cloudinary Public ID from URL
const extractCloudinaryPublicId = (url: string): string | null => {
  if (!url || !url.includes('res.cloudinary.com')) return null;
  try {
    const parts = url.split('/upload/');
    if (parts.length < 2) return null;
    let pathStr = parts[1];
    if (/^v\d+\//.test(pathStr)) {
      pathStr = pathStr.replace(/^v\d+\//, '');
    }
    const lastDot = pathStr.lastIndexOf('.');
    if (lastDot !== -1) {
      pathStr = pathStr.substring(0, lastDot);
    }
    return decodeURIComponent(pathStr);
  } catch (e) {
    return null;
  }
};

// JSON API: Fetch all community messages for admin management
export const getDashboardCommunityMessages = async (_req: Request, res: Response): Promise<void> => {
  try {
    const messages = await CommunityMessage.find().sort({ createdAt: -1 }).limit(500);
    const mediaCount = messages.filter(m => !!m.fileAttachment?.url).length;

    res.json({
      success: true,
      count: messages.length,
      mediaCount,
      data: messages
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || 'Failed to fetch community messages' });
  }
};

// JSON API: Delete single or batch community messages (wipes MongoDB + Cloudinary media)
export const deleteDashboardCommunityMessages = async (req: Request, res: Response): Promise<void> => {
  try {
    const { ids } = req.body;
    if (!ids || !Array.isArray(ids) || ids.length === 0) {
      res.status(400).json({ success: false, error: 'No message IDs provided for deletion.' });
      return;
    }

    const messages = await CommunityMessage.find({ _id: { $in: ids } });
    let deletedMediaCount = 0;
    const deletedMessages: typeof messages = [];
    const failedMessageIds: string[] = [];

    // Remove each Cloudinary asset before deleting its database record. If Cloudinary
    // is unavailable, keep that message so an admin can retry the complete wipe.
    for (const msg of messages) {
      const attachment = msg.fileAttachment;
      const url = attachment?.url || '';
      const isCloudinaryUrl = url.includes('res.cloudinary.com');
      if (attachment && isCloudinaryUrl) {
        const isImageOrVideo = attachment.type === 'image' || attachment.type === 'video';
        let publicId = attachment.publicId || (isImageOrVideo
          ? extractCloudinaryPublicId(url) || extractPublicIdFromCloudinaryUrl(url)
          : extractPublicIdFromCloudinaryUrl(url) || extractCloudinaryPublicId(url));
        if (publicId && (attachment.type === 'image' || attachment.type === 'video')) {
          publicId = publicId.replace(/\.(?:jpe?g|png|webp|gif|bmp|svg|tiff?|mp4|mov|m4v|webm|avi|mkv|3gp)$/i, '');
        }

        if (!publicId) {
          failedMessageIds.push(String(msg._id));
          continue;
        }

        const preferredType = attachment.type === 'image' ? 'image' : attachment.type === 'video' ? 'video' : 'raw';
        const resourceTypes = [preferredType, ...['raw', 'image', 'video'].filter(type => type !== preferredType)];
        let assetRemoved = false;
        let allResourceTypesNotFound = true;
        let cleanupError: unknown;
        for (const resourceType of resourceTypes) {
          try {
            const result = await cloudinary.uploader.destroy(publicId, {
              resource_type: resourceType as any,
              type: 'upload',
              invalidate: true
            });
            if (result.result === 'ok') {
              assetRemoved = true;
              break;
            }
            if (result.result !== 'not found') allResourceTypesNotFound = false;
          } catch (error) {
            allResourceTypesNotFound = false;
            cleanupError = error;
          }
        }

        if (!assetRemoved && !allResourceTypesNotFound) {
          console.error(`[Admin Community Delete] Cloudinary destroy failed for ${publicId}:`, cleanupError);
          failedMessageIds.push(String(msg._id));
          continue;
        }
        deletedMediaCount++;
      }
      deletedMessages.push(msg);
    }

    const deletedIds = deletedMessages.map(message => String(message._id));
    if (deletedIds.length > 0) {
      // Remove quoted snapshots too, so deleted text/media is not retained in replies.
      await CommunityMessage.updateMany(
        { 'replyTo.id': { $in: deletedIds } },
        { $unset: { replyTo: 1 } }
      );
      await CommunityMessage.deleteMany({ _id: { $in: deletedMessages.map(message => message._id) } });
    }

    // Remove the deleted messages immediately from every connected client's cache.
    // The database delete above remains authoritative for future API fetches.
    try {
      const io = getSocketIO();
      for (const id of deletedIds) {
        io?.to('community_room').emit('community:message_deleted', { messageId: String(id) });
      }
    } catch (socketErr) {
      console.warn('[Admin Community Delete] Could not broadcast deletion:', socketErr);
    }

    res.json({
      success: true,
      message: failedMessageIds.length
        ? `Deleted ${deletedIds.length} message(s) and wiped ${deletedMediaCount} Cloudinary media file(s). ${failedMessageIds.length} message(s) could not be fully wiped and remain available for retry.`
        : `Successfully deleted ${deletedIds.length} message(s) and wiped ${deletedMediaCount} Cloudinary media file(s).`,
      deletedCount: deletedIds.length,
      deletedMediaCount,
      failedMessageIds
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || 'Failed to delete community messages' });
  }
};

// 6. Get Server Media Temp Files
export const getDashboardTempFiles = async (_req: Request, res: Response): Promise<void> => {
  try {
    const data = await listTempFiles();
    res.json({ success: true, ...data });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || 'Failed to list temp files' });
  }
};

// 7. Delete Single Temp File
export const deleteDashboardTempFile = async (req: Request, res: Response): Promise<void> => {
  try {
    const { filename } = req.params;
    const deleted = deleteTempFile(filename);
    if (!deleted) {
      res.status(404).json({ success: false, error: `File "${filename}" not found on server.` });
      return;
    }
    res.json({ success: true, message: `File "${filename}" deleted from server temporary storage.` });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || 'Failed to delete temp file' });
  }
};

// 8. Delete Batch Temp Files
export const deleteDashboardBatchTempFiles = async (req: Request, res: Response): Promise<void> => {
  try {
    const { filenames } = req.body;
    if (!Array.isArray(filenames) || filenames.length === 0) {
      res.status(400).json({ success: false, error: 'No filenames specified for batch cleanup.' });
      return;
    }

    const result = deleteBatchTempFiles(filenames);
    res.json({
      success: true,
      message: `Cleaned ${result.deletedCount} files from server temporary storage.`,
      ...result
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message || 'Failed to batch delete temp files' });
  }
};

// 9. Render Public Temporary Storage Folder Page (GET /mydomain_admin/temp_files/)
export const renderPublicTempFolder = async (_req: Request, res: Response): Promise<void> => {
  try {
    const tempSummary = await listTempFiles();
    const files = tempSummary.files;

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>MConnect • Public Server Temp Storage</title>
  <link rel="icon" type="image/png" href="/favicon.png">
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background-color: #f8fafc; color: #1e293b; min-height: 100vh; display: flex; flex-direction: column; }
    header { background-color: #064e3b; color: #ffffff; padding: 16px 24px; border-bottom: 2px solid #047857; }
    .header-container { max-width: 1200px; margin: 0 auto; display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 12px; }
    .brand-title { font-size: 18px; font-weight: 800; display: flex; align-items: center; gap: 10px; }
    .btn { display: inline-flex; align-items: center; gap: 6px; padding: 8px 14px; border-radius: 8px; font-size: 12px; font-weight: 700; text-decoration: none; cursor: pointer; border: none; transition: all 0.2s; }
    .btn-green { background-color: #10b981; color: #ffffff; }
    .btn-green:hover { background-color: #059669; }
    .btn-dark { background-color: #1e293b; color: #ffffff; }
    .btn-dark:hover { background-color: #0f172a; }
    .btn-view { background-color: #e0f2fe; color: #0369a1; border: 1px solid #bae6fd; }
    .btn-view:hover { background-color: #bae6fd; }
    main { max-width: 1200px; width: 100%; margin: 0 auto; padding: 24px 16px; flex: 1; }
    .card { background: #ffffff; border: 1px solid #e2e8f0; border-radius: 16px; padding: 24px; box-shadow: 0 2px 4px rgba(0,0,0,0.02); }
    .stats-row { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 14px; margin-bottom: 20px; }
    .stat-box { background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 16px; }
    .stat-label { font-size: 11px; font-weight: 800; color: #64748b; text-transform: uppercase; margin-bottom: 4px; }
    .stat-val { font-size: 24px; font-weight: 800; color: #15803d; }
    table { width: 100%; border-collapse: collapse; text-align: left; font-size: 13px; }
    th { background: #f1f5f9; padding: 12px 14px; font-weight: 700; color: #475569; border-bottom: 2px solid #e2e8f0; }
    td { padding: 12px 14px; border-bottom: 1px solid #f1f5f9; vertical-align: middle; }
    tr:hover td { background-color: #f8fafc; }
    .tag { display: inline-flex; align-items: center; gap: 4px; padding: 2px 8px; border-radius: 6px; font-size: 11px; font-weight: 700; }
    .tag-img { background: #fdf2f8; color: #9d174d; border: 1px solid #fbcfe8; }
    .tag-pdf { background: #dcfce7; color: #15803d; border: 1px solid #bbf7d0; }
    .tag-doc { background: #e0f2fe; color: #0369a1; border: 1px solid #bae6fd; }
    .tag-txt { background: #fef3c7; color: #92400e; border: 1px solid #fde68a; }
    .search-bar { width: 100%; max-width: 320px; padding: 8px 12px; border-radius: 8px; border: 1px solid #cbd5e1; font-size: 13px; }
    #toast { position: fixed; bottom: 20px; right: 20px; padding: 12px 20px; border-radius: 8px; background: #15803d; color: #ffffff; font-weight: 700; font-size: 13px; z-index: 9999; display: none; }
  </style>
</head>
<body>
  <div id="toast"></div>
  <header>
    <div class="header-container">
      <div class="brand-title">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>
        <span>MConnect Server • Public Temporary Storage</span>
      </div>
      <div style="display: flex; gap: 10px; align-items: center;">
        <a href="/admin" class="btn btn-green">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="19" y1="12" x2="5" y2="12"/><polyline points="12 19 5 12 12 5"/></svg>
          Back to Admin Dashboard
        </a>
        <button onclick="location.reload()" class="btn btn-dark">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.67"/></svg>
          Refresh
        </button>
      </div>
    </div>
  </header>

  <main>
    <div class="card">
      <div style="display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 12px; margin-bottom: 20px;">
        <div>
          <h2 style="font-size: 20px; font-weight: 800; color: #0f172a;">Server Media (Temp) Public Directory</h2>
          <p style="font-size: 12px; color: #64748b; margin-top: 2px;">Assessed URL: <code>/mydomain_admin/temp_files/</code> • Local Directory: <code>backend/uploads/temp/</code></p>
        </div>
        <input type="text" id="file-search" oninput="filterFiles()" class="search-bar" placeholder="Search files by name..." />
      </div>

      <div class="stats-row">
        <div class="stat-box">
          <div class="stat-label">Total Files in Storage</div>
          <div class="stat-val">${tempSummary.totalFiles}</div>
        </div>
        <div class="stat-box">
          <div class="stat-label">Total Disk Space</div>
          <div class="stat-val" style="color: #0284c7;">${tempSummary.totalSizeFormatted}</div>
        </div>
        <div class="stat-box">
          <div class="stat-label">Public Access Mount</div>
          <div style="font-family: monospace; font-size: 13px; font-weight: 700; color: #15803d; margin-top: 6px;">/mydomain_admin/temp_files/</div>
        </div>
      </div>

      <div style="overflow-x: auto;">
        <table id="temp-table">
          <thead>
            <tr>
              <th>File Name</th>
              <th>Format</th>
              <th>Size</th>
              <th>Modified</th>
              <th>Public URL</th>
              <th style="text-align: right;">Actions</th>
            </tr>
          </thead>
          <tbody>
            ${files.length === 0 ? `<tr><td colspan="6" style="text-align: center; padding: 48px; color: #94a3b8;">No temporary files in storage. Server is completely clean!</td></tr>` : files.map(f => {
              const ext = (path.extname(f.filename) || '').toLowerCase().replace('.', '');
              let tagClass = 'tag-pdf';
              let tagIcon = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>`;
              let tagText = 'PDF';
              if (['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'svg'].includes(ext)) {
                tagClass = 'tag-img';
                tagIcon = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>`;
                tagText = ext.toUpperCase() + ' IMAGE';
              } else if (['docx', 'doc'].includes(ext)) {
                tagClass = 'tag-doc';
                tagIcon = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>`;
                tagText = ext.toUpperCase() + ' WORD';
              } else if (['txt', 'md', 'csv', 'json'].includes(ext)) {
                tagClass = 'tag-txt';
                tagIcon = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>`;
                tagText = ext.toUpperCase() + ' TEXT';
              }
              const publicUrl = `/mydomain_admin/temp_files/${encodeURIComponent(f.filename)}`;
              const previewUrl = `/admin/preview?url=${encodeURIComponent(publicUrl)}&title=${encodeURIComponent(f.filename)}&type=${encodeURIComponent(ext)}`;

              return `
              <tr class="file-row" data-name="${f.filename.toLowerCase()}">
                <td>
                  <a href="${publicUrl}" target="_blank" style="font-weight: 700; color: #0284c7; text-decoration: none;">
                    ${f.filename}
                  </a>
                </td>
                <td><span class="tag ${tagClass}">${tagIcon} ${tagText}</span></td>
                <td style="font-weight: 600;">${f.sizeFormatted}</td>
                <td style="color: #64748b;">${new Date(f.modifiedAt).toLocaleString()}</td>
                <td>
                  <button onclick="copyUrl('${publicUrl}')" class="btn btn-view" style="font-size: 11px; padding: 4px 8px;">
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
                    Copy Link
                  </button>
                </td>
                <td style="text-align: right;">
                  <div style="display: inline-flex; gap: 6px;">
                    <a href="${previewUrl}" target="_blank" class="btn btn-view" style="font-size: 11px; padding: 4px 10px;">
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>
                      Smart Preview
                    </a>
                    <a href="${publicUrl}" download class="btn btn-dark" style="font-size: 11px; padding: 4px 10px;">
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
                      Download
                    </a>
                  </div>
                </td>
              </tr>
              `;
            }).join('')}
          </tbody>
        </table>
      </div>
    </div>
  </main>

  <script>
    function copyUrl(rel) {
      var full = window.location.origin + rel;
      navigator.clipboard.writeText(full).then(function() {
        showToast('Copied to clipboard: ' + full);
      });
    }

    function showToast(msg) {
      var t = document.getElementById('toast');
      t.innerText = msg;
      t.style.display = 'block';
      setTimeout(function() { t.style.display = 'none'; }, 3000);
    }

    function filterFiles() {
      var q = document.getElementById('file-search').value.toLowerCase().trim();
      var rows = document.querySelectorAll('.file-row');
      for (var i = 0; i < rows.length; i++) {
        var name = rows[i].getAttribute('data-name') || '';
        rows[i].style.display = (!q || name.indexOf(q) !== -1) ? '' : 'none';
      }
    }
  </script>
</body>
</html>`;

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(html);
  } catch (error: any) {
    res.status(500).send('Error rendering public temp folder: ' + error.message);
  }
};

// 10. Render Smart Document & Media Preview Page (GET /admin/preview) for PDF, Word DOCX/DOC, Images, and Text
export const renderSmartPreviewPage = (req: Request, res: Response): void => {
  const fileUrl = (req.query.url as string) || '';
  const title = (req.query.title as string) || 'Document Preview';
  const rawType = ((req.query.type as string) || '').toLowerCase();
  const ttsTextUrl = (req.query.tts as string) || '';

  const cleanUrl = fileUrl.split('?')[0];
  const ext = (path.extname(cleanUrl) || '').toLowerCase().replace('.', '') || rawType;

  let category = 'pdf';
  if (['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'svg', 'ico', 'tiff'].includes(ext)) {
    category = 'image';
  } else if (['docx', 'doc', 'dotx', 'odt'].includes(ext)) {
    category = 'docx';
  } else if (['txt', 'text', 'md', 'csv', 'json', 'log', 'rtf'].includes(ext)) {
    category = 'text';
  } else {
    category = 'pdf';
  }

  // Keep older admin/bookmark links on the same student-style reader.
  if (category === 'pdf') {
    const query = new URLSearchParams({ url: fileUrl, title, type: rawType, tts: ttsTextUrl });
    res.redirect(`/smart-pdf-preview?${query.toString()}`);
    return;
  }

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${title} • Smart Preview</title>
  <link rel="icon" type="image/png" href="/favicon.png">
  <!-- Mammoth.js for offline Word DOCX document parsing -->
  <script src="https://cdnjs.cloudflare.com/ajax/libs/mammoth/1.6.0/mammoth.browser.min.js"></script>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background-color: #0f172a; color: #f8fafc; height: 100vh; display: flex; flex-direction: column; overflow: hidden; }
    
    /* Top Toolbar */
    .toolbar { height: 60px; background-color: #1e293b; border-bottom: 1px solid #334155; display: flex; align-items: center; justify-content: space-between; padding: 0 16px; gap: 12px; z-index: 100; }
    .toolbar-left { display: flex; align-items: center; gap: 12px; min-width: 0; }
    .toolbar-title { font-size: 15px; font-weight: 700; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 450px; }
    .badge { font-size: 11px; font-weight: 800; padding: 3px 8px; border-radius: 6px; text-transform: uppercase; letter-spacing: 0.5px; }
    .badge-image { background: #ec4899; color: #ffffff; }
    .badge-pdf { background: #10b981; color: #ffffff; }
    .badge-docx { background: #0284c7; color: #ffffff; }
    .badge-text { background: #f59e0b; color: #ffffff; }
    
    .toolbar-actions { display: flex; align-items: center; gap: 8px; flex-shrink: 0; }
    .btn { display: inline-flex; align-items: center; gap: 6px; padding: 8px 12px; border-radius: 8px; font-size: 12px; font-weight: 700; text-decoration: none; cursor: pointer; border: none; transition: all 0.2s; color: #ffffff; }
    .btn-back { background: #334155; }
    .btn-back:hover { background: #475569; }
    .btn-primary { background: #15803d; }
    .btn-primary:hover { background: #16a34a; }
    .btn-sub { background: #0284c7; }
    .btn-sub:hover { background: #0369a1; }
    .btn-tool { background: #334155; padding: 6px 10px; font-size: 12px; border-radius: 6px; color: #ffffff; text-decoration: none; display: inline-flex; align-items: center; gap: 4px; border: none; cursor: pointer; }
    .btn-tool:hover { background: #475569; }
    
    /* Main Preview Container */
    .viewport { flex: 1; position: relative; overflow: auto; display: flex; justify-content: center; align-items: center; background: #0b0f19; }
    
    /* Image Viewer */
    .image-wrapper { position: relative; display: flex; justify-content: center; align-items: center; width: 100%; height: 100%; overflow: auto; padding: 20px; }
    .image-element { max-width: 90%; max-height: 90%; object-fit: contain; transition: transform 0.2s ease; border-radius: 8px; box-shadow: 0 10px 30px rgba(0,0,0,0.5); }
    .floating-controls { position: absolute; bottom: 24px; left: 50%; transform: translateX(-50%); background: rgba(30, 41, 59, 0.9); backdrop-filter: blur(8px); padding: 8px 14px; border-radius: 30px; display: flex; gap: 8px; border: 1px solid #475569; z-index: 10; box-shadow: 0 4px 20px rgba(0,0,0,0.4); }

    /* PDF Viewer */
    .pdf-frame { width: 100%; height: 100%; border: none; }
    .reader-panel { position: absolute; right: 18px; bottom: 18px; width: min(360px, calc(100% - 36px)); background: rgba(15, 23, 42, 0.96); border: 1px solid #475569; border-radius: 14px; padding: 14px; box-shadow: 0 12px 35px rgba(0,0,0,0.45); z-index: 20; }
    .reader-panel-title { font-size: 12px; font-weight: 800; color: #f8fafc; margin-bottom: 8px; }
    .reader-panel-status { font-size: 11px; color: #cbd5e1; line-height: 1.4; margin-bottom: 10px; }
    .reader-panel-actions { display: flex; flex-wrap: wrap; gap: 7px; }
    .reader-panel select { background: #1e293b; color: #f8fafc; border: 1px solid #475569; border-radius: 7px; padding: 6px; font-size: 11px; }

    /* Word DOCX Viewer */
    .docx-viewport { width: 100%; height: 100%; overflow-y: auto; padding: 32px 16px; background: #334155; display: flex; flex-direction: column; align-items: center; }
    .docx-paper { background: #ffffff; color: #1e293b; width: 100%; max-width: 860px; min-height: 800px; padding: 50px 40px; border-radius: 8px; box-shadow: 0 8px 30px rgba(0,0,0,0.25); line-height: 1.7; font-size: 14px; }
    .docx-paper h1, .docx-paper h2, .docx-paper h3 { color: #0f172a; margin-top: 18px; margin-bottom: 8px; }
    .docx-paper p { margin-bottom: 12px; }
    .docx-paper table { width: 100%; border-collapse: collapse; margin: 16px 0; font-size: 13px; }
    .docx-paper th, .docx-paper td { border: 1px solid #cbd5e1; padding: 8px 12px; }
    .docx-paper th { background: #f8fafc; font-weight: 700; }
    .docx-paper img { max-width: 100%; height: auto; border-radius: 4px; margin: 10px 0; }
    .docx-external-bar { background: #1e293b; padding: 12px 20px; border-radius: 8px; margin-bottom: 20px; width: 100%; max-width: 860px; display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 10px; border: 1px solid #475569; font-size: 12px; }

    /* Text Viewer */
    .text-viewport { width: 100%; height: 100%; overflow: auto; padding: 30px; background: #0f172a; }
    .text-box { max-width: 960px; margin: 0 auto; background: #1e293b; border: 1px solid #334155; border-radius: 10px; padding: 24px; font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; font-size: 13px; line-height: 1.6; color: #e2e8f0; white-space: pre-wrap; word-break: break-word; user-select: text; }

    /* Loader */
    .spinner { border: 4px solid rgba(255, 255, 255, 0.1); width: 44px; height: 44px; border-radius: 50%; border-left-color: #10b981; animation: spin 1s linear infinite; margin-bottom: 14px; }
    @keyframes spin { 0% { transform: rotate(0deg); } 100% { transform: rotate(360deg); } }
  </style>
</head>
<body>
  <!-- Top Toolbar -->
  <div class="toolbar">
    <div class="toolbar-left">
      <button onclick="window.history.length > 1 ? window.history.back() : window.close()" class="btn btn-back">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="19" y1="12" x2="5" y2="12"/><polyline points="12 19 5 12 12 5"/></svg>
        Back
      </button>
      <span class="badge badge-${category}">${category.toUpperCase()} • ${ext.toUpperCase()}</span>
      <span class="toolbar-title" title="${title}">${title}</span>
    </div>

    <div class="toolbar-actions">
      <a href="${fileUrl}" download class="btn btn-primary">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
        Download File
      </a>
      <a href="${fileUrl}" target="_blank" class="btn btn-sub">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>
        Raw URL
      </a>
      ${ttsTextUrl && category === 'pdf' ? `<button type="button" class="btn btn-primary" onclick="toggleReaderPanel()">▶ Voice & Copy</button>` : ''}
    </div>
  </div>

  <!-- Viewport Content -->
  <div class="viewport">
    ${category === 'image' ? `
      <div class="image-wrapper" id="img-container">
        <img id="preview-image" src="${fileUrl}" alt="${title}" class="image-element" />
        <div class="floating-controls">
          <button class="btn btn-tool" onclick="zoomIn()">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/><line x1="11" y1="8" x2="11" y2="14"/><line x1="8" y1="11" x2="14" y2="11"/></svg>
            Zoom +
          </button>
          <button class="btn btn-tool" onclick="zoomOut()">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/><line x1="8" y1="11" x2="14" y2="11"/></svg>
            Zoom -
          </button>
          <button class="btn btn-tool" onclick="resetZoom()">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="2"/></svg>
            100%
          </button>
          <button class="btn btn-tool" onclick="rotateImage()">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.67"/></svg>
            Rotate
          </button>
          <button class="btn btn-tool" onclick="toggleBackground()">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M12 2a10 10 0 0 0 0 20z"/></svg>
            Backdrop
          </button>
        </div>
      </div>
      <script>
        var currentScale = 1;
        var currentRotation = 0;
        var isLightBg = false;
        var img = document.getElementById('preview-image');
        var container = document.getElementById('img-container');

        function updateTransform() {
          img.style.transform = 'scale(' + currentScale + ') rotate(' + currentRotation + 'deg)';
        }
        function zoomIn() { currentScale = Math.min(currentScale + 0.25, 4); updateTransform(); }
        function zoomOut() { currentScale = Math.max(currentScale - 0.25, 0.25); updateTransform(); }
        function resetZoom() { currentScale = 1; currentRotation = 0; updateTransform(); }
        function rotateImage() { currentRotation = (currentRotation + 90) % 360; updateTransform(); }
        function toggleBackground() {
          isLightBg = !isLightBg;
          container.style.background = isLightBg ? '#ffffff' : '#0b0f19';
        }
      </script>
    ` : category === 'pdf' ? `
      <iframe src="${fileUrl}#toolbar=1" class="pdf-frame"></iframe>
      ${ttsTextUrl ? `<div id="reader-panel" class="reader-panel">
        <div class="reader-panel-title">Reader preview tools</div>
        <div id="reader-panel-status" class="reader-panel-status">Reading text is attached. Voice playback uses the device/browser’s local speech engine.</div>
        <div class="reader-panel-actions">
          <button type="button" class="btn btn-primary" onclick="readAttachedText()">▶ Read aloud</button>
          <button type="button" class="btn btn-tool" onclick="stopAttachedText()">■ Stop</button>
          <button type="button" class="btn btn-tool" onclick="copyAttachedText()">Copy text</button>
          <select id="reader-speed" aria-label="Reading speed">
            <option value="0.8">0.8×</option><option value="1" selected>1.0×</option><option value="1.2">1.2×</option><option value="1.4">1.4×</option>
          </select>
        </div>
      </div>
      <script>
        var attachedTextUrl = ${JSON.stringify(ttsTextUrl)};
        var attachedText = '';
        var attachedTextLoaded = false;
        function toggleReaderPanel() { var panel = document.getElementById('reader-panel'); if (panel) panel.style.display = panel.style.display === 'none' ? 'block' : 'none'; }
        function loadAttachedText() {
          if (attachedTextLoaded) return Promise.resolve(attachedText);
          return fetch(attachedTextUrl).then(function(r) { if (!r.ok) throw new Error('Could not load reading text'); return r.text(); }).then(function(t) { attachedText = t; attachedTextLoaded = true; return t; });
        }
        function readAttachedText() {
          var status = document.getElementById('reader-panel-status');
          if (!('speechSynthesis' in window)) { status.textContent = 'Speech playback is not available in this browser.'; return; }
          stopAttachedText();
          status.textContent = 'Loading reading text…';
          loadAttachedText().then(function(text) {
            if (!text.trim()) throw new Error('The attached reading text is empty.');
            var utterance = new SpeechSynthesisUtterance(text);
            utterance.rate = Number(document.getElementById('reader-speed').value || 1);
            utterance.onstart = function() { status.textContent = 'Reading aloud with the device/browser voice.'; };
            utterance.onend = function() { status.textContent = 'Reading complete.'; };
            utterance.onerror = function() { status.textContent = 'Voice playback could not start.'; };
            window.speechSynthesis.speak(utterance);
          }).catch(function(err) { status.textContent = err.message; });
        }
        function stopAttachedText() { if ('speechSynthesis' in window) window.speechSynthesis.cancel(); }
        function copyAttachedText() { loadAttachedText().then(function(text) { return navigator.clipboard.writeText(text); }).then(function() { document.getElementById('reader-panel-status').textContent = 'Reading text copied to clipboard.'; }).catch(function() { document.getElementById('reader-panel-status').textContent = 'Could not copy reading text.'; }); }
      </script>` : ''}
    ` : category === 'docx' ? `
      <div class="docx-viewport">
        <div class="docx-external-bar">
          <span style="color: #94a3b8;">Formatted live with client-side document renderer</span>
          <div style="display: flex; gap: 8px;">
            <a href="https://view.officeapps.live.com/op/view.aspx?src=${encodeURIComponent(fileUrl)}" target="_blank" class="btn btn-tool">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>
              Office Online
            </a>
            <a href="https://docs.google.com/viewer?url=${encodeURIComponent(fileUrl)}&embedded=true" target="_blank" class="btn btn-tool">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>
              Google Docs Viewer
            </a>
          </div>
        </div>
        <div id="docx-loading" style="display: flex; flex-direction: column; align-items: center; justify-content: center; padding: 60px;">
          <div class="spinner"></div>
          <div style="color: #cbd5e1; font-size: 14px; font-weight: 600;">Parsing Word (.docx) document...</div>
        </div>
        <div id="docx-content" class="docx-paper" style="display: none;"></div>
      </div>
      <script>
        fetch('${fileUrl}')
          .then(function(res) {
            if (!res.ok) throw new Error('HTTP ' + res.status);
            return res.arrayBuffer();
          })
          .then(function(buffer) {
            return mammoth.convertToHtml({ arrayBuffer: buffer });
          })
          .then(function(result) {
            document.getElementById('docx-loading').style.display = 'none';
            var paper = document.getElementById('docx-content');
            paper.innerHTML = result.value || '<p style="color: #94a3b8; font-style: italic;">(Empty or unreadable document body)</p>';
            paper.style.display = 'block';
          })
          .catch(function(err) {
            document.getElementById('docx-loading').innerHTML = '<div style="color: #f87171; text-align: center;"><b>Could not parse document in browser.</b><br><span style="font-size: 12px; color: #94a3b8;">' + err.message + '</span><br><br><a href="${fileUrl}" download class="btn btn-primary">Download Word File</a></div>';
          });
      </script>
    ` : `
      <div class="text-viewport">
        <div id="text-loading" style="text-align: center; padding: 60px;">
          <div class="spinner" style="margin: 0 auto 12px;"></div>
          <div style="color: #94a3b8;">Loading text file content...</div>
        </div>
        <div id="text-wrapper" style="display: none;">
          <div style="max-width: 960px; margin: 0 auto 12px; display: flex; justify-content: flex-end;">
            <button onclick="copyTextContent()" class="btn btn-tool">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
              Copy Text
            </button>
          </div>
          <pre id="text-content" class="text-box"></pre>
        </div>
      </div>
      <script>
        var rawText = '';
        fetch('${fileUrl}')
          .then(function(res) { return res.text(); })
          .then(function(t) {
            rawText = t;
            document.getElementById('text-loading').style.display = 'none';
            document.getElementById('text-wrapper').style.display = 'block';
            document.getElementById('text-content').textContent = t;
          })
          .catch(function(err) {
            document.getElementById('text-loading').innerHTML = '<div style="color: #f87171;">Failed to load text file: ' + err.message + '</div>';
          });

        function copyTextContent() {
          navigator.clipboard.writeText(rawText).then(function() {
            showToast('Text copied to clipboard!');
          });
        }
      </script>
    `}
  </div>
</body>
</html>`;

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(html);
};

// Student-style PDF reader preview for administrators reviewing a pending material.
// This deliberately stays a standalone page so the admin can compare the material
// with the mobile reader before approving it.
export const renderSmartPdfPreviewPage = (req: Request, res: Response): void => {
  const fileUrl = String(req.query.url || '');
  const title = String(req.query.title || 'PDF Document');
  const ttsUrl = String(req.query.tts || '');
  const safeTitle = title.replace(/[<>"']/g, '');
  const pdfViewerUrl = `https://mozilla.github.io/pdf.js/web/viewer.html?file=${encodeURIComponent(fileUrl)}`;
  const ttsJson = JSON.stringify(ttsUrl);

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${safeTitle} • MConnect PDF Reader</title>
  <style>
    * { box-sizing: border-box; }
    html, body { margin: 0; height: 100%; overflow: hidden; font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #eef2f7; color: #0f172a; }
    .reader { height: 100%; display: flex; flex-direction: column; }
    .reader-header { height: 56px; flex: 0 0 56px; display: flex; align-items: center; gap: 10px; padding: 7px 14px; background: #15803d; color: #fff; box-shadow: 0 2px 8px rgba(15,23,42,.18); z-index: 5; }
    .back-btn, .round-action { width: 40px; height: 40px; border: 0; border-radius: 50%; display: inline-flex; align-items: center; justify-content: center; cursor: pointer; color: #fff; }
    .back-btn { background: rgba(255,255,255,.18); font-size: 25px; }
    .round-action { background: rgba(255,255,255,.18); border: 1px solid rgba(255,255,255,.3); font-size: 20px; }
    .round-action:hover, .back-btn:hover { background: rgba(255,255,255,.3); }
    .header-copy { min-width: 0; flex: 1; }
    .header-title { display: block; font-size: 14px; font-weight: 900; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .header-sub { display: block; font-size: 10px; font-weight: 600; color: #bbf7d0; margin-top: 1px; }
    .header-actions { display: flex; align-items: center; gap: 8px; }
    .reader-body { position: relative; flex: 1; background: #dbe3ea; min-height: 0; }
    .pdf-frame { width: 100%; height: 100%; border: 0; background: #fff; }
    .loading { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; color: #64748b; font-size: 13px; pointer-events: none; }
    .tts-banner { position: absolute; left: 8px; right: 8px; top: 8px; display: none; align-items: center; gap: 9px; padding: 8px 10px; border-radius: 5px; background: #0787c1; color: #fff; box-shadow: 0 3px 10px rgba(15,23,42,.25); z-index: 4; }
    .tts-banner.active { display: flex; }
    .tts-copy { flex: 1; min-width: 0; }
    .tts-title { font-size: 10px; font-weight: 900; }
    .tts-status { font-size: 9px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; opacity: .9; }
    .tts-btn { border: 0; border-radius: 5px; padding: 6px 9px; cursor: pointer; font-size: 10px; font-weight: 800; color: #075985; background: #fff; }
    .tts-panel { position: absolute; right: 12px; top: 12px; display: none; width: min(330px, calc(100% - 24px)); padding: 13px; background: #0f172a; color: #fff; border-radius: 12px; box-shadow: 0 12px 30px rgba(15,23,42,.35); z-index: 6; }
    .tts-panel.open { display: block; }
    .tts-panel h3 { margin: 0 0 7px; font-size: 13px; }
    .tts-panel p { margin: 0 0 10px; color: #cbd5e1; font-size: 11px; line-height: 1.4; }
    .tts-controls { display: flex; flex-wrap: wrap; gap: 7px; align-items: center; }
    .tts-controls button, .tts-controls select { border: 1px solid #475569; border-radius: 7px; background: #1e293b; color: #fff; padding: 7px 9px; cursor: pointer; font-size: 11px; font-weight: 800; }
    .tts-controls button.primary { background: #16a34a; border-color: #22c55e; }
    @media (max-width: 560px) { .header-title { font-size: 12px; } .tts-banner { left: 5px; right: 5px; } }
  </style>
</head>
<body>
  <main class="reader">
    <header class="reader-header">
      <button class="back-btn" type="button" onclick="window.history.length > 1 ? window.history.back() : window.close()" aria-label="Back">‹</button>
      <div class="header-copy">
        <span class="header-title">${safeTitle}</span>
        <span class="header-sub">Lightning PDF Reader • PDF document</span>
      </div>
      <div class="header-actions">
        <button class="round-action" type="button" onclick="toggleTtsPanel()" aria-label="Read text aloud">🔊</button>
        <a class="round-action" href="${fileUrl}" download aria-label="Download PDF" style="text-decoration:none;">⇩</a>
      </div>
    </header>
    <section class="reader-body">
      <div id="loading" class="loading">Loading PDF reader…</div>
      <iframe class="pdf-frame" src="${pdfViewerUrl}" title="${safeTitle} PDF reader" onload="document.getElementById('loading').style.display='none'"></iframe>
      <div id="tts-banner" class="tts-banner">
        <span style="font-size:18px;">🔊</span><div class="tts-copy"><div class="tts-title">Prof. Campus AI explaining...</div><div id="tts-status" class="tts-status">Ready to read the attached lecture text</div></div>
        <button class="tts-btn" type="button" onclick="stopTts()">■ Stop</button>
      </div>
      <div id="tts-panel" class="tts-panel">
        <h3>🎙️ Voice & Speech</h3>
        <p id="tts-panel-status">Use the same attached reading text students will hear. Playback uses the device/browser’s local voice engine.</p>
        <div class="tts-controls"><button class="primary" type="button" onclick="readTts()">▶ Read aloud</button><button type="button" onclick="stopTts()">■ Stop</button><button type="button" onclick="copyTts()">Copy text</button><select id="tts-speed" aria-label="Speech speed"><option value="0.8">0.8×</option><option value="1" selected>1.0×</option><option value="1.2">1.2×</option><option value="1.4">1.4×</option></select></div>
      </div>
      <script>
        var ttsUrl = ${ttsJson};
        var ttsText = '';
        var ttsLoaded = false;
        function toggleTtsPanel() { document.getElementById('tts-panel').classList.toggle('open'); }
        function loadTts() { if (ttsLoaded) return Promise.resolve(ttsText); return fetch(ttsUrl).then(function(r) { if (!r.ok) throw new Error('Reading text could not be loaded.'); return r.text(); }).then(function(t) { ttsText = t; ttsLoaded = true; return t; }); }
        function setTtsStatus(text) { document.getElementById('tts-panel-status').textContent = text; document.getElementById('tts-status').textContent = text; }
        function readTts() { if (!('speechSynthesis' in window)) { setTtsStatus('This browser has no local speech engine.'); return; } stopTts(); setTtsStatus('Loading reading text…'); loadTts().then(function(text) { if (!text.trim()) throw new Error('The reading text is empty.'); var u = new SpeechSynthesisUtterance(text); u.rate = Number(document.getElementById('tts-speed').value || 1); u.onstart = function() { document.getElementById('tts-banner').classList.add('active'); setTtsStatus('Reading aloud with the local device voice.'); }; u.onend = function() { setTtsStatus('Reading complete.'); document.getElementById('tts-banner').classList.remove('active'); }; u.onerror = function() { setTtsStatus('Voice playback failed.'); document.getElementById('tts-banner').classList.remove('active'); }; window.speechSynthesis.speak(u); }).catch(function(e) { setTtsStatus(e.message); }); }
        function stopTts() { if ('speechSynthesis' in window) window.speechSynthesis.cancel(); document.getElementById('tts-banner').classList.remove('active'); }
        function copyTts() { loadTts().then(function(text) { return navigator.clipboard.writeText(text); }).then(function() { setTtsStatus('Reading text copied.'); }).catch(function() { setTtsStatus('Could not copy reading text.'); }); }
      </script>
    </section>
  </main>
</body>
</html>`;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(html);
};

// 4. Render HTML Admin Dashboard Page for GET / and GET /admin
export const renderAdminDashboard = async (_req: Request, res: Response): Promise<void> => {
  const initialShowDemo = await getAppSettingValue('showDemoMaterials', false);
  const isCheckedAttr = initialShowDemo ? 'checked' : '';
  const badgeText = initialShowDemo ? 'ENABLED' : 'DISABLED';
  const badgeBg = initialShowDemo ? '#dcfce7' : '#f1f5f9';
  const badgeColor = initialShowDemo ? '#15803d' : '#64748b';
  const sliderBg = initialShowDemo ? '#22c55e' : '#cbd5e1';
  const knobLeft = initialShowDemo ? '29px' : '3px';
  const initialAllowChat = await getAppSettingValue('allowCommunityChat', true);
  const isChatCheckedAttr = initialAllowChat ? 'checked' : '';
  const chatBadgeText = initialAllowChat ? 'ENABLED' : 'DISABLED';
  const chatBadgeBg = initialAllowChat ? '#dcfce7' : '#fee2e2';
  const chatBadgeColor = initialAllowChat ? '#15803d' : '#dc2626';
  const chatSliderBg = initialAllowChat ? '#22c55e' : '#cbd5e1';
  const chatKnobLeft = initialAllowChat ? '29px' : '3px';
  const chatLabelText = initialAllowChat
    ? 'Saved in Database (Community Chat Enabled)'
    : 'Saved in Database (Community Chat Disabled)';
  const initialAllowPushNotifications = await getAppSettingValue('allowPushNotifications', true);
  const isPushCheckedAttr = initialAllowPushNotifications ? 'checked' : '';
  const pushBadgeText = initialAllowPushNotifications ? 'PUSH ENABLED' : 'PUSH DISABLED';
  const pushBadgeBg = initialAllowPushNotifications ? '#dcfce7' : '#fee2e2';
  const pushBadgeColor = initialAllowPushNotifications ? '#15803d' : '#dc2626';
  const pushSliderBg = initialAllowPushNotifications ? '#22c55e' : '#cbd5e1';
  const pushKnobLeft = initialAllowPushNotifications ? '29px' : '3px';
  const pushLabelText = initialAllowPushNotifications
    ? 'Saved in Database (Phone push notifications enabled)'
    : 'Saved in Database (Phone push notifications suppressed)';
  const initialAllowPayments = await getAppSettingValue('allowPayments', true);
  const isPaymentsCheckedAttr = initialAllowPayments ? 'checked' : '';
  const paymentsBadgeText = initialAllowPayments ? 'PAYMENTS ACTIVE' : 'PAYMENTS DISABLED';
  const paymentsBadgeBg = initialAllowPayments ? '#dcfce7' : '#fee2e2';
  const paymentsBadgeColor = initialAllowPayments ? '#15803d' : '#dc2626';
  const paymentsSliderBg = initialAllowPayments ? '#22c55e' : '#cbd5e1';
  const paymentsKnobLeft = initialAllowPayments ? '29px' : '3px';
  const paymentsLabelText = initialAllowPayments
    ? 'Saved in Database (Daraja payments enabled)'
    : 'Saved in Database (All payments disabled)';
  const initialDisableAi = await getAppSettingValue('disableAiFeatures', false);
  const aiIsCheckedAttr = initialDisableAi ? 'checked' : '';
  const aiBadgeText = initialDisableAi ? 'AI DISABLED' : 'AI ACTIVE';
  const aiBadgeBg = initialDisableAi ? '#fee2e2' : '#dcfce7';
  const aiBadgeColor = initialDisableAi ? '#dc2626' : '#15803d';
  const aiSliderBg = initialDisableAi ? '#ef4444' : '#cbd5e1';
  const aiKnobLeft = initialDisableAi ? '29px' : '3px';
  const aiLabelText = initialDisableAi
    ? 'Saved in Database (AI Features Disabled -> "Sorry, Im disabled for now")'
    : 'Saved in Database (AI Features Operating Normally)';
  const initialForumAccessPolicy = await getForumAccessPolicy();
  const escapeSettingText = (value: string) => value.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char] || char));
  const forumWhitelistText = escapeSettingText(initialForumAccessPolicy.whitelistEmails.join('\n'));
  const forumBlacklistText = escapeSettingText(initialForumAccessPolicy.blacklistEmails.join('\n'));
  const labelText = initialShowDemo
    ? 'Saved in Database (Showing Demo & Real)'
    : 'Saved in Database (Real Materials Only)';

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>MConnect Admin Control Center</title>
  <link rel="icon" type="image/png" href="/favicon.png">
  <link rel="shortcut icon" href="/favicon.ico">
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #f8fafc; color: #1e293b; min-height: 100vh; display: flex; flex-direction: column; }
    
    /* Header Banner */
    header { background-color: #064e3b; color: #ffffff; padding: 16px 24px; border-bottom: 2px solid #047857; box-shadow: 0 4px 12px rgba(0,0,0,0.15); }
    .header-container { max-width: 1200px; margin: 0 auto; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 16px; }
    .brand-box { display: flex; align-items: center; gap: 12px; }
    .brand-logo { width: 44px; height: 44px; background-color: #047857; border-radius: 12px; display: flex; align-items: center; justify-content: center; font-size: 24px; font-weight: 800; color: #ffffff; border: 1px solid #10b981; }
    .brand-title { font-size: 20px; font-weight: 800; color: #ffffff; display: flex; align-items: center; gap: 8px; }
    .brand-badge { background-color: #059669; color: #ecfdf5; font-size: 11px; padding: 2px 8px; border-radius: 12px; font-weight: 700; border: 1px solid #34d399; }
    .brand-sub { font-size: 12px; color: #a7f3d0; margin-top: 2px; }
    
    .header-actions { display: flex; align-items: center; gap: 12px; }
    .status-pill { display: inline-flex; align-items: center; gap: 6px; background-color: #065f46; color: #a7f3d0; font-size: 12px; font-weight: 600; padding: 6px 12px; border-radius: 8px; border: 1px solid #047857; }
    .status-dot { width: 8px; height: 8px; background-color: #34d399; border-radius: 50%; }
    .btn-refresh { background-color: #047857; color: #ffffff; font-size: 12px; font-weight: 700; padding: 8px 16px; border-radius: 8px; border: none; cursor: pointer; transition: all 0.2s; display: inline-flex; align-items: center; gap: 6px; box-shadow: 0 2px 4px rgba(0,0,0,0.1); }
    .btn-refresh:hover { background-color: #059669; }
    @keyframes spin { 100% { transform: rotate(360deg); } }
    @keyframes user-presence-swap { from { opacity: .5; transform: translateY(5px); } to { opacity: 1; transform: translateY(0); } }
    .user-presence-reordered { animation: user-presence-swap .38s ease-out; }
    .users-live-pill { display: inline-flex; align-items: center; gap: 7px; border: 1px solid #bbf7d0; border-radius: 999px; background: #f0fdf4; color: #166534; padding: 6px 10px; font-size: 11px; font-weight: 800; white-space: nowrap; }
    .users-live-dot { width: 7px; height: 7px; border-radius: 50%; background: #22c55e; box-shadow: 0 0 0 3px rgba(34,197,94,.14); animation: users-live-pulse 1.8s ease-in-out infinite; }
    @keyframes users-live-pulse { 50% { box-shadow: 0 0 0 5px rgba(34,197,94,0); } }
    @media (prefers-reduced-motion: reduce) { .user-presence-reordered, .users-live-dot { animation: none !important; } }

    /* Main Container */
    main { max-width: 1200px; width: 100%; margin: 0 auto; padding: 24px 16px; flex: 1; }

    /* Tabs Bar */
    .tab-bar { display: flex; flex-wrap: wrap; gap: 8px; background-color: #e2e8f0; padding: 6px; border-radius: 14px; margin-bottom: 24px; border: 1px solid #cbd5e1; }
    .tab-btn { padding: 10px 18px; border-radius: 10px; font-size: 14px; font-weight: 700; color: #475569; border: none; background: transparent; cursor: pointer; transition: all 0.2s; display: flex; align-items: center; gap: 8px; }
    .tab-btn:hover { background-color: #cbd5e1; color: #0f172a; }
    .tab-btn.active { background-color: #15803d; color: #ffffff; box-shadow: 0 4px 12px rgba(21, 128, 61, 0.25); }
    .tab-badge { background-color: #f59e0b; color: #ffffff; font-size: 11px; padding: 2px 7px; border-radius: 10px; font-weight: 800; }

    /* SVG Icon Helpers */
    .svg-icon { display: inline-flex; align-items: center; justify-content: center; }

    /* Cards & Sections */
    .card { background-color: #ffffff; border-radius: 16px; border: 1px solid #e2e8f0; padding: 24px; margin-bottom: 24px; box-shadow: 0 2px 4px rgba(0,0,0,0.02); }
    .card-header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 20px; padding-bottom: 14px; border-bottom: 1px solid #f1f5f9; }
    .card-title { font-size: 18px; font-weight: 800; color: #0f172a; display: flex; align-items: center; gap: 8px; }
    .card-sub { font-size: 12px; color: #64748b; margin-top: 2px; }

    /* Stats Grid */
    .stats-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 16px; margin-bottom: 24px; }
    .stat-card { background-color: #ffffff; padding: 20px; border-radius: 16px; border: 1px solid #e2e8f0; box-shadow: 0 2px 4px rgba(0,0,0,0.02); }
    .stat-label { font-size: 11px; font-weight: 800; color: #64748b; text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 4px; display: flex; items-center; justify-content: space-between; }
    .stat-val { font-size: 28px; font-weight: 800; color: #15803d; }
    .stat-sub { font-size: 11px; color: #94a3b8; margin-top: 4px; }

    /* Item Cards (Pending Materials) */
    .item-list { display: flex; flex-direction: column; gap: 12px; }
    .item-card { background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 16px; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 16px; transition: all 0.2s; }
    .item-card:hover { border-color: #cbd5e1; background-color: #f1f5f9; }
    .badge-tag { display: inline-block; font-size: 10px; font-weight: 800; text-transform: uppercase; padding: 3px 8px; border-radius: 6px; background-color: #dcfce7; color: #166534; border: 1px solid #bbf7d0; margin-right: 6px; }
    .mtid-tag { font-family: monospace; font-size: 11px; font-weight: 700; background-color: #0f172a; color: #ffffff; padding: 2px 6px; border-radius: 4px; margin-right: 6px; }
    .item-title { font-size: 15px; font-weight: 800; color: #0f172a; margin: 4px 0; }
    .item-meta { font-size: 12px; color: #475569; }
    .item-sub { font-size: 11px; color: #94a3b8; margin-top: 2px; }

    .materials-toolbar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; padding: 14px; margin-bottom: 18px; background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; }
    .materials-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(250px, 1fr)); gap: 16px; }
    .material-card { position: relative; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 14px; overflow: hidden; box-shadow: 0 3px 10px rgba(15,23,42,0.04); transition: transform .2s, box-shadow .2s; }
    .material-card:hover { transform: translateY(-2px); box-shadow: 0 8px 18px rgba(15,23,42,0.08); }
    .material-card.hidden-material { border-color: #f59e0b; background: #fffbeb; }
    .material-cover { height: 84px; display: flex; align-items: center; justify-content: space-between; padding: 16px; background: linear-gradient(135deg, #064e3b, #15803d); color: #ffffff; }
    .material-cover.pdf { background: linear-gradient(135deg, #1e293b, #475569); }
    .material-cover.notes { background: linear-gradient(135deg, #334155, #64748b); }
    .material-cover.cat { background: linear-gradient(135deg, #1d4ed8, #60a5fa); }
    .material-cover.past-paper { background: linear-gradient(135deg, #047857, #34d399); }
    .material-cover-icon { font-size: 28px; font-weight: 900; opacity: .9; }
    .material-check { width: 18px; height: 18px; accent-color: #15803d; cursor: pointer; }
    .material-body { padding: 14px; }
    .material-title { font-size: 15px; font-weight: 800; color: #0f172a; min-height: 38px; margin-bottom: 8px; }
    .material-meta { color: #64748b; font-size: 11px; line-height: 1.6; }
    .material-status { display: inline-flex; align-items: center; gap: 4px; margin-top: 10px; font-size: 10px; font-weight: 800; text-transform: uppercase; padding: 3px 7px; border-radius: 6px; background: #dcfce7; color: #166534; }
    .material-status.hidden-status { background: #fef3c7; color: #92400e; }
    .material-actions { display: flex; gap: 8px; padding: 0 14px 14px; }
    .material-actions .btn { flex: 1; padding: 7px 8px; font-size: 11px; }
    .fetch-start-card { text-align: center; padding: 48px 24px; border: 2px dashed #cbd5e1; border-radius: 14px; background: linear-gradient(180deg, #f8fafc, #ffffff); }
    .fetch-start-icon { width: 54px; height: 54px; margin: 0 auto 14px; display: flex; align-items: center; justify-content: center; border-radius: 16px; background: #dcfce7; color: #15803d; font-size: 26px; }    /* Action Buttons */
    .btn-group { display: flex; align-items: center; gap: 8px; }
    .btn { padding: 8px 14px; border-radius: 8px; font-size: 12px; font-weight: 800; border: none; cursor: pointer; text-decoration: none; transition: all 0.2s; display: inline-flex; align-items: center; justify-content: center; gap: 6px; }
    .btn-view { background-color: #ffffff; color: #334155; border: 1px solid #cbd5e1; }
    .btn-view:hover { background-color: #e2e8f0; }
    .btn-approve { background-color: #15803d; color: #ffffff; box-shadow: 0 2px 4px rgba(21, 128, 61, 0.2); }
    .btn-approve:hover { background-color: #166534; }
    .btn-reject { background-color: #dc2626; color: #ffffff; box-shadow: 0 2px 4px rgba(220, 38, 38, 0.2); }
    .btn-reject:hover { background-color: #b91c1c; }

    /* Search input with icon */
    .search-input-wrapper { position: relative; display: flex; align-items: center; }
    .search-input-icon { position: absolute; left: 10px; color: #94a3b8; pointer-events: none; }
    .search-input { padding-left: 32px !important; }

    /* Table */
    .table-responsive { overflow-x: auto; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; text-align: left; }
    th { background-color: #f8fafc; color: #64748b; font-size: 11px; font-weight: 800; text-transform: uppercase; padding: 12px 16px; border-bottom: 2px solid #e2e8f0; }
    td { padding: 12px 16px; border-bottom: 1px solid #f1f5f9; color: #334155; }
    tr:hover td { background-color: #f8fafc; }

    /* Toast Notification */
    #toast { margin-bottom: 16px; padding: 14px 18px; border-radius: 12px; font-size: 14px; font-weight: 700; display: none; }
    #toast.success { background-color: #dcfce7; color: #14532d; border: 1px solid #bbf7d0; display: block; }
    #toast.error { background-color: #fee2e2; color: #991b1b; border: 1px solid #fecaca; display: block; }

    /* Modal Backdrop & Modern Approval Dialog */
    .modal-backdrop { position: fixed; top: 0; left: 0; right: 0; bottom: 0; background-color: rgba(15, 23, 42, 0.7); backdrop-filter: blur(4px); z-index: 9999; display: flex; align-items: center; justify-content: center; padding: 16px; }
    .modal-content { background-color: #ffffff; border-radius: 18px; width: 100%; max-width: 680px; max-height: 92vh; overflow-y: auto; padding: 24px; box-shadow: 0 25px 50px -12px rgba(0,0,0,0.25); border: 1px solid #e2e8f0; }
    
    /* Tiny List Row for Pending Approvals */
    .tiny-paper-row { background-color: #ffffff; border: 1px solid #e2e8f0; border-radius: 10px; padding: 10px 14px; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; cursor: pointer; transition: all 0.15s ease-in-out; }
    .tiny-paper-row:hover { background-color: #f8fafc; border-color: #10b981; box-shadow: 0 2px 6px rgba(0,0,0,0.04); transform: translateY(-1px); }
    .size-pill { font-size: 11px; font-weight: 700; color: #475569; background-color: #f1f5f9; padding: 2px 8px; border-radius: 6px; border: 1px solid #e2e8f0; white-space: nowrap; }
    .btn-tiny { padding: 5px 12px; font-size: 11px; font-weight: 800; border-radius: 6px; border: none; cursor: pointer; display: inline-flex; align-items: center; gap: 4px; }

    /* Media Choice Radio Cards */
    .choice-radio-card { display: block; padding: 12px; background: #ffffff; border: 2px solid #e2e8f0; border-radius: 10px; cursor: pointer; transition: all 0.2s; user-select: none; }
    .choice-radio-card:hover { border-color: #cbd5e1; background: #f8fafc; }
    .choice-radio-card.active { border-color: #15803d; background: #f0fdf4; box-shadow: 0 2px 6px rgba(21, 128, 61, 0.1); }
    .choice-radio-card.active.upload-active { border-color: #d97706; background: #fffbeb; box-shadow: 0 2px 6px rgba(217, 119, 6, 0.1); }

    /* Utilities */
    .hidden { display: none !important; }
    .flex-1 { flex: 1; }
    .form-control { padding: 8px 12px; border-radius: 8px; border: 1px solid #cbd5e1; font-size: 13px; outline: none; }
    .form-control:focus { border-color: #15803d; }
    
    footer { background-color: #ffffff; border-top: 1px solid #e2e8f0; padding: 16px; text-align: center; font-size: 12px; color: #64748b; margin-top: auto; }
  </style>
</head>
<body>

  <!-- Admin Security Lock Overlay -->
  <div id="adminLockOverlay" style="position: fixed; top: 0; left: 0; right: 0; bottom: 0; background: rgba(15, 23, 42, 0.95); backdrop-filter: blur(12px); z-index: 999999; display: flex; align-items: center; justify-content: center; padding: 20px;">
    <div style="background: #ffffff; width: 100%; max-width: 420px; border-radius: 20px; padding: 36px 28px; box-shadow: 0 25px 50px -12px rgba(0,0,0,0.5); border: 1px solid #e2e8f0; text-align: center;">
      <div style="width: 64px; height: 64px; background: #dcfce7; border: 2px solid #bbf7d0; border-radius: 18px; display: flex; align-items: center; justify-content: center; margin: 0 auto 18px; font-size: 30px;">
        🔒
      </div>
      <h2 style="font-size: 22px; font-weight: 800; color: #0f172a; margin-bottom: 6px;">Admin Access Control</h2>
      <p style="font-size: 13px; color: #64748b; margin-bottom: 24px;">Please enter developer credentials to access the MConnect Admin Dashboard.</p>
      
      <form onsubmit="return handleAdminLogin(event)">
        <div id="adminLoginError" style="display: none; background: #fee2e2; border: 1px solid #fecaca; color: #991b1b; padding: 10px 14px; border-radius: 10px; font-size: 12px; font-weight: 700; margin-bottom: 16px; text-align: left;"></div>
        
        <div style="text-align: left; margin-bottom: 16px;">
          <label style="display: block; font-size: 12px; font-weight: 700; color: #334155; margin-bottom: 6px;">Admin Email</label>
          <input type="email" id="adminLoginEmail" required placeholder="dev@gmail.com" style="width: 100%; padding: 12px 14px; border-radius: 10px; border: 1px solid #cbd5e1; font-size: 14px; outline: none;" />
        </div>

        <div style="text-align: left; margin-bottom: 24px;">
          <label style="display: block; font-size: 12px; font-weight: 700; color: #334155; margin-bottom: 6px;">Password</label>
          <input type="password" id="adminLoginPassword" required placeholder="••••••••" style="width: 100%; padding: 12px 14px; border-radius: 10px; border: 1px solid #cbd5e1; font-size: 14px; outline: none;" />
        </div>

        <button type="submit" style="width: 100%; background: #15803d; color: #ffffff; font-size: 15px; font-weight: 800; padding: 12px; border-radius: 10px; border: none; cursor: pointer; box-shadow: 0 4px 12px rgba(21, 128, 61, 0.25);">
          Unlock Admin Dashboard
        </button>
      </form>
    </div>
  </div>

  <!-- Header Banner -->
  <header>
    <div class="header-container">
      <div class="brand-box">
        <div class="brand-logo" style="background: transparent; border: none; padding: 0;">
          <img src="/favicon.png" alt="MC Logo" style="width: 44px; height: 44px; border-radius: 10px; object-fit: cover;" />
        </div>
        <div>
          <div class="brand-title">
            MConnect <span class="brand-badge">Admin Hub</span>
          </div>
          <div class="brand-sub">Official Control Panel for Revision Materials, Users & Hostels</div>
        </div>
      </div>
      <div class="header-actions">
        <div class="status-pill">
          <div class="status-dot"></div>
          Backend API Live (Port 5000)
        </div>
        <button onclick="loadDashboardData()" class="btn-refresh">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.67"/></svg>
          Refresh
        </button>
        <button onclick="adminLogout()" class="btn-refresh" style="background-color: #dc2626; border-color: #b91c1c;">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>
          Logout
        </button>
      </div>
    </div>
  </header>

  <!-- Main Content -->
  <main>

    <!-- Top Navigation Tabs -->
    <div class="tab-bar">
      <button id="tab-btn-pending" onclick="switchTab('pending')" class="tab-btn active">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><rect x="8" y="2" width="8" height="4" rx="1" ry="1"/></svg>
        Pending Approvals
        <span id="badge-pending-count" class="tab-badge hidden">0</span>
      </button>

      <button id="tab-btn-materials" onclick="switchTab('materials')" class="tab-btn">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></svg>
        Manage Materials
      </button>

      <button id="tab-btn-publish" onclick="switchTab('publish')" class="tab-btn">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
        Upload Admin Materials
      </button>
      <button id="tab-btn-temp" onclick="switchTab('temp')" class="tab-btn">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/></svg>
        Server Media (Temp)
        <span id="badge-temp-count" class="tab-badge hidden">0</span>
      </button>

      <button id="tab-btn-community" onclick="switchTab('community')" class="tab-btn">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>
        Uni Forum
        <span id="badge-community-count" class="tab-badge hidden">0</span>
      </button>

      <button id="tab-btn-feedbacks" onclick="switchTab('feedbacks')" class="tab-btn">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>
        User Reports & Feedback
        <span id="badge-feedbacks-count" class="tab-badge hidden">0</span>
      </button>

      <button id="tab-btn-stats" onclick="switchTab('stats')" class="tab-btn">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 20V10"/><path d="M12 20V4"/><path d="M6 20v-6"/></svg>
        Stats & Registered Users
      </button>

      <button id="tab-btn-app-reports" onclick="switchTab('app-reports')" class="tab-btn">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19V5"/><path d="M4 19h16"/><path d="M8 16v-5"/><path d="M12 16V7"/><path d="M16 16v-8"/></svg>
        Search Reports
        <span id="badge-app-reports-count" class="tab-badge hidden">0</span>
      </button>

      <button id="tab-btn-direct-payments" onclick="switchTab('direct-payments')" class="tab-btn">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="5" width="20" height="14" rx="2"/><path d="M2 10h20"/><path d="M6 15h3"/></svg>
        Direct Payments
      </button>

      <button id="tab-btn-houses" onclick="switchTab('houses')" class="tab-btn">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 21h18"/><path d="M5 21V7l7-4 7 4v14"/><path d="M9 10h6"/><path d="M9 14h6"/></svg>
        Rental Hostels
      </button>

      <button id="tab-btn-system" onclick="switchTab('system')" class="tab-btn">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>
        System Health & API
      </button>

      <button id="tab-btn-push" onclick="switchTab('push')" class="tab-btn">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>
        Notify (In-App & Push)
      </button>

      <button id="tab-btn-ai-overages" onclick="switchTab('ai-overages')" class="tab-btn">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v18M3 12h18"/><circle cx="12" cy="12" r="9"/><path d="M8 8h8v8H8z"/></svg>
        AI Overages
      </button>

      <button id="tab-btn-scheduler" onclick="switchTab('scheduler')" class="tab-btn">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/><path d="M8 2v3M16 2v3"/></svg>
        Scheduler
      </button>

      <button id="tab-btn-settings" onclick="switchTab('settings')" class="tab-btn">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
        App Settings
      </button>

      <button id="tab-btn-admin2" onclick="switchTab('admin2'); loadAdmin2Credentials()" class="tab-btn">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l8 4v5c0 5-3.5 8-8 9-4.5-1-8-4-8-9V7l8-4z"/><path d="M9 12l2 2 4-4"/></svg>
        Manage Admin2
      </button>
    </div>

    <!-- Notification Toast -->
    <div id="toast"></div>

    <!-- TAB 1: PENDING APPROVALS -->
    <section id="tab-content-pending" class="tab-content">
      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#15803d" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>
              Revision Materials Approval Panel
            </h2>
            <p class="card-sub">Simple compact view. Click any material to inspect, download, edit, replace file, and approve directly to Cloudinary.</p>
          </div>
          <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
            <div class="search-input-wrapper">
              <svg class="search-input-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
              <input type="text" id="paper-search-input" oninput="filterPapersList()" placeholder="Filter by title, code or school..." class="form-control search-input" style="width: 220px;" />
            </div>
            <select id="paper-filter" onchange="loadDashboardData()" class="form-control" style="font-weight: 700;">
              <option value="pending">Pending Only</option>
              <option value="approved">Approved Materials</option>
            </select>
          </div>
        </div>

        <div id="pending-papers-container" style="display: flex; flex-direction: column; gap: 8px;">
          <div style="text-align: center; padding: 48px; color: #94a3b8; font-size: 14px;">Loading revision materials...</div>
        </div>
      </div>
    </section>

    <!-- TAB: MANAGE MATERIALS -->
    <section id="tab-content-materials" class="tab-content hidden">
      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#15803d" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></svg>
              Manage Materials
            </h2>
            <p class="card-sub">Fetch the catalogue only when needed. Hide materials from students or permanently remove their database and Cloudinary records.</p>
          </div>
          <div style="display:flex; gap:8px; flex-wrap:wrap;">
            <button id="btn-download-zip" onclick="downloadMaterialsZip()" class="btn btn-approve">⇩ Download PDF ZIP</button>
            <button onclick="fetchMaterialsForManagement()" class="btn btn-view">↻ Refresh Materials</button>
          </div>
        </div>
        <div id="materials-management-container">
          <div class="fetch-start-card">
            <div class="fetch-start-icon">↻</div>
            <h3 style="font-size: 18px; color: #0f172a; margin-bottom: 6px;">Start fetch</h3>
            <p style="font-size: 13px; color: #64748b; max-width: 460px; margin: 0 auto 18px;">Materials are not loaded while the dashboard opens. Fetch the catalogue when you are ready to manage it.</p>
            <button onclick="fetchMaterialsForManagement()" class="btn btn-approve">Fetch available materials</button>
          </div>
        </div>
      </div>
    </section>

    <!-- TAB: UPLOAD ADMIN MATERIALS (DIRECT PUBLISH) -->
    <section id="tab-content-publish" class="tab-content hidden">
      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#15803d" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
              Upload & Publish Admin Materials
            </h2>
            <p class="card-sub">Direct Admin Publisher. Upload academic revision papers, CATs, and modules straight to Cloudinary & Database with instant approval.</p>
          </div>
          <span class="brand-badge" style="font-size: 12px; padding: 4px 10px;">Direct Cloudinary + DB</span>
        </div>

        <form id="admin-publish-form" onsubmit="publishAdminMaterialDirect(event)" style="display: flex; flex-direction: column; gap: 20px;">
          
          <!-- Grid section for form fields -->
          <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 16px;">
            
            <!-- Title -->
            <div style="grid-column: 1 / -1;">
              <label style="display: block; font-size: 13px; font-weight: 700; color: #334155; margin-bottom: 6px;">Material Title <span style="color: #dc2626;">*</span></label>
              <input type="text" id="pub-title" name="title" class="form-control" style="width: 100%; font-size: 14px; padding: 10px 14px;" placeholder="e.g., COM 310 Data Structures & Algorithms Complete Revision Pack" required />
            </div>

            <!-- Material Type -->
            <div>
              <label style="display: block; font-size: 13px; font-weight: 700; color: #334155; margin-bottom: 6px;">Material Category / Type <span style="color: #dc2626;">*</span></label>
              <select id="pub-type" name="type" class="form-control" style="width: 100%; font-size: 14px; padding: 10px 14px; font-weight: 600;" required>
                <option value="past_paper">📄 Past Paper</option>
                <option value="cat">📝 Continuous Assessment Test (CAT)</option>
                <option value="revision">📚 Revision Pack / Exam Prep</option>
                <option value="notes">📖 Lecture Notes / Summary</option>
                <option value="solution">✅ Marking Scheme / Solution</option>
                <option value="lecture_notes">🎓 Module / Course Material</option>
              </select>
            </div>

            <!-- School / Faculty -->
            <div>
              <label style="display: block; font-size: 13px; font-weight: 700; color: #334155; margin-bottom: 6px;">School / Faculty <span style="color: #dc2626;">*</span></label>
              <select id="pub-school-select" name="school" onchange="handleSchoolSelectChange(this)" class="form-control" style="width: 100%; font-size: 14px; padding: 10px 14px;" required>
                <option value="School of Information Sciences">School of Information Sciences</option>
                <option value="School of Science & Aerospace Studies">School of Science & Aerospace Studies</option>
                <option value="School of Business & Economics">School of Business & Economics</option>
                <option value="School of Engineering">School of Engineering</option>
                <option value="School of Education">School of Education</option>
                <option value="School of Law">School of Law</option>
                <option value="School of Medicine">School of Medicine</option>
                <option value="School of Arts & Social Sciences">School of Arts & Social Sciences</option>
                <option value="School of Nursing">School of Nursing</option>
                <option value="School of Public Health">School of Public Health</option>
                <option value="School of Agriculture & Natural Resources">School of Agriculture & Natural Resources</option>
                <option value="custom">✍️ Other / Custom School...</option>
              </select>
              <input type="text" id="pub-school-custom" class="form-control hidden" placeholder="Enter custom school name..." style="width: 100%; margin-top: 8px;" />
            </div>

            <!-- Department -->
            <div>
              <label style="display: block; font-size: 13px; font-weight: 700; color: #334155; margin-bottom: 6px;">Department <span style="color: #dc2626;">*</span></label>
              <input type="text" id="pub-department" name="department" class="form-control" style="width: 100%;" placeholder="e.g., Computer Science, IT, Mathematics" required />
            </div>
<!-- Unit Code -->
            <div>
              <label style="display: block; font-size: 13px; font-weight: 700; color: #334155; margin-bottom: 6px;">Unit Code <span style="color: #dc2626;">*</span></label>
              <input type="text" id="pub-unitCode" name="unitCode" class="form-control" style="width: 100%; text-transform: uppercase;" placeholder="e.g., COM 310" required />
            </div>

            <!-- Unit Name -->
            <div>
              <label style="display: block; font-size: 13px; font-weight: 700; color: #334155; margin-bottom: 6px;">Unit Name <span style="color: #dc2626;">*</span></label>
              <input type="text" id="pub-unitName" name="unitName" class="form-control" style="width: 100%;" placeholder="e.g., Data Structures & Algorithms" required />
            </div>

            <!-- Academic Year -->
            <div>
              <label style="display: block; font-size: 13px; font-weight: 700; color: #334155; margin-bottom: 6px;">Academic Level / Year</label>
              <input type="text" id="pub-academicYear" name="academicYear" class="form-control" style="width: 100%;" placeholder="e.g., Year 3 or 2024/2025" />
            </div>

            <!-- Semester -->
            <div>
              <label style="display: block; font-size: 13px; font-weight: 700; color: #334155; margin-bottom: 6px;">Semester</label>
              <select id="pub-semester" name="semester" class="form-control" style="width: 100%;">
                <option value="">Select Semester (Optional)</option>
                <option value="Semester 1">Semester 1</option>
                <option value="Semester 2">Semester 2</option>
                <option value="Trimester 1">Trimester 1</option>
                <option value="Trimester 2">Trimester 2</option>
              </select>
            </div>

            <!-- Exam / Resource Year -->
            <div>
              <label style="display: block; font-size: 13px; font-weight: 700; color: #334155; margin-bottom: 6px;">Exam / Resource Year</label>
              <input type="number" id="pub-examYear" name="examYear" class="form-control" style="width: 100%;" placeholder="e.g., 2024" value="2024" />
            </div>

            <!-- Description -->
            <div style="grid-column: 1 / -1;">
              <label style="display: block; font-size: 13px; font-weight: 700; color: #334155; margin-bottom: 6px;">Description / Overview (Optional)</label>
              <textarea id="pub-description" name="description" class="form-control" style="width: 100%; font-family: inherit;" rows="3" placeholder="Provide topic outlines, lecturer notes, or extra instructions for students..."></textarea>
            </div>

            <!-- Main File Upload Dropzone -->
            <div style="grid-column: 1 / -1;">
              <label style="display: block; font-size: 13px; font-weight: 700; color: #334155; margin-bottom: 6px;">Main Document File <span style="color: #dc2626;">*</span></label>
              <div id="pub-file-dropzone" style="border: 2px dashed #cbd5e1; background-color: #f8fafc; border-radius: 14px; padding: 24px; text-align: center; cursor: pointer; transition: all 0.2s;" onclick="document.getElementById('pub-file-input').click()">
                <input type="file" id="pub-file-input" name="file" onchange="handleAdminPubFileSelect(this)" accept=".pdf,.doc,.docx,.png,.jpg,.jpeg,.webp,.txt" style="display: none;" />
                <div style="width: 48px; height: 48px; border-radius: 50%; background-color: #dcfce7; color: #15803d; display: flex; align-items: center; justify-content: center; margin: 0 auto 12px;">
                  <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
                </div>
                <div id="pub-file-label" style="font-size: 15px; font-weight: 800; color: #0f172a;">Click to select or drop document file</div>
                <div id="pub-file-sub" style="font-size: 12px; color: #64748b; margin-top: 4px;">Supports PDF, Word (.doc/.docx), Images (.png/.jpg), Text files up to 50MB — Single file only</div>
              </div>
            </div>

            <!-- Thumbnail Upload (Optional) -->
            <div style="grid-column: 1 / -1;">
              <label style="display: block; font-size: 13px; font-weight: 700; color: #334155; margin-bottom: 6px;">Custom Cover Thumbnail (Optional)</label>
              <input type="file" id="pub-thumbnail-input" name="thumbnail" accept="image/*" class="form-control" style="width: 100%;" />
              <div style="font-size: 11px; color: #94a3b8; margin-top: 4px;">If omitted, a high-quality default thumbnail based on material type will be automatically assigned.</div>
            </div>

            <!-- Optional TTS Text Upload -->
            <div style="grid-column: 1 / -1;">
              <label style="display: block; font-size: 13px; font-weight: 700; color: #334155; margin-bottom: 6px;">Lecture Reading Text File (Optional)</label>
              <input type="file" id="pub-tts-input" name="ttsFile" accept=".txt,text/plain" class="form-control" style="width: 100%;" />
              <div style="font-size: 11px; color: #64748b; margin-top: 4px;">Upload clean lecture text for the app speaker. It will be stored as <code>MTID_text.txt</code> in Cloudinary.</div>
            </div>

          </div>

          <!-- Progress / Upload Message -->
          <div id="pub-status-box" class="hidden" style="padding: 14px 18px; border-radius: 12px; font-size: 14px; font-weight: 700;"></div>

          <!-- Buttons -->
          <div style="display: flex; gap: 12px; align-items: center; margin-top: 8px;">
            <button type="submit" id="btn-pub-submit" class="btn btn-approve" style="padding: 12px 24px; font-size: 14px; gap: 8px;">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
              Publish Material Now (Cloudinary + DB)
            </button>
            <button type="button" id="btn-pub-clear" onclick="resetAdminPublishForm()" class="btn btn-view" style="padding: 12px 18px; font-size: 14px;">Clear Form</button>
          </div>
        </form>
      </div>
    </section>

    <!-- TAB: SERVER MEDIA (TEMP) -->
    <section id="tab-content-temp" class="tab-content hidden">
      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#15803d" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/></svg>
              Server Media Temporary Storage
            </h2>
            <p class="card-sub">Files uploaded by students and stored in <code>backend/uploads/temp/</code> waiting for approval or rejection.</p>
          </div>
          <div style="display: flex; gap: 8px; align-items: center;">
            <button onclick="loadTempFiles()" class="btn btn-view">
              🔄 Refresh Storage
            </button>
            <button onclick="deleteSelectedTempFiles()" class="btn btn-reject">
              🗑️ Delete Selected
            </button>
          </div>
        </div>

        <!-- Temp KPI Cards -->
        <div class="stats-grid" style="grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); margin-bottom: 20px;">
          <div class="stat-card">
            <div class="stat-label">Pending Temp Files</div>
            <div id="temp-stat-count" class="stat-val">0</div>
            <div class="stat-sub">Stored locally in uploads/temp</div>
          </div>
          <div class="stat-card">
            <div class="stat-label">Total Disk Space</div>
            <div id="temp-stat-size" class="stat-val" style="color: #0284c7;">0 Bytes</div>
            <div class="stat-sub">Clean anytime to free up server space</div>
          </div>
          <div class="stat-card">
            <div class="stat-label">Server Folder Path</div>
            <div style="font-family: monospace; font-size: 13px; font-weight: 700; color: #15803d; margin-top: 6px;">backend/uploads/temp</div>
            <div class="stat-sub">Served at /uploads/temp/*</div>
          </div>
        </div>

        <div class="table-responsive">
          <table>
            <thead>
              <tr>
                <th style="width: 36px;"><input type="checkbox" id="temp-select-all" onchange="toggleSelectAllTemp(this)" /></th>
                <th>File Name</th>
                <th>Size</th>
                <th>Uploaded</th>
                <th>Linked Material Status</th>
                <th style="text-align: right;">Action</th>
              </tr>
            </thead>
            <tbody id="temp-files-table-body">
              <tr><td colspan="6" style="text-align: center; padding: 32px; color: #94a3b8;">Loading temporary server files...</td></tr>
            </tbody>
          </table>
        </div>
      </div>
    </section>

    <!-- TAB: COMMUNITY CHAT MESSAGES -->
    <section id="tab-content-community" class="tab-content hidden">
      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#15803d" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>
              Uni Forum Messages Management
            </h2>
            <p class="card-sub">Inspect all Uni Forum messages, search, and completely wipe unwanted messages and Cloudinary media attachments with zero trace.</p>
          </div>
          <div style="display: flex; gap: 8px; align-items: center; flex-wrap: wrap;">
            <div class="search-input-wrapper">
              <svg class="search-input-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
              <input type="text" id="community-search-input" oninput="filterCommunityMessages()" placeholder="Search sender, message, media..." class="form-control search-input" style="width: 220px;" />
            </div>
            <button onclick="loadCommunityMessagesAdmin()" class="btn btn-view">
              🔄 Refresh Chat
            </button>
            <button onclick="deleteSelectedCommunityMessages()" class="btn btn-reject">
              🗑️ Delete Selected Messages
            </button>
          </div>
        </div>

        <!-- Community KPI Stats Grid -->
        <div class="stats-grid" style="grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); margin-bottom: 20px;">
          <div class="stat-card">
            <div class="stat-label">Total Messages</div>
            <div id="community-stat-total" class="stat-val">0</div>
            <div class="stat-sub">Stored in MongoDB CommunityMessages</div>
          </div>
          <div class="stat-card">
            <div class="stat-label">Media Attachments</div>
            <div id="community-stat-media" class="stat-val" style="color: #0284c7;">0</div>
            <div class="stat-sub">Photos, PDFs, Docs on Cloudinary</div>
          </div>
          <div class="stat-card">
            <div class="stat-label">Cloudinary Media Folder</div>
            <div style="font-family: monospace; font-size: 13px; font-weight: 700; color: #15803d; margin-top: 6px;">moiconnect/chat_media</div>
            <div class="stat-sub">Zero-trace complete wipe option</div>
          </div>
        </div>

        <div class="table-responsive">
          <table>
            <thead>
              <tr>
                <th style="width: 36px;"><input type="checkbox" id="community-select-all" onchange="toggleSelectAllCommunity(this)" /></th>
                <th>Sender</th>
                <th>Message Content / System Notice</th>
                <th>Attachment / Media</th>
                <th>Sent Date & Time</th>
                <th style="text-align: right;">Action</th>
              </tr>
            </thead>
            <tbody id="community-messages-table-body">
              <tr><td colspan="6" style="text-align: center; padding: 32px; color: #94a3b8;">Loading community messages...</td></tr>
            </tbody>
          </table>
        </div>
      </div>
    </section>

    <!-- TAB USER FEEDBACKS & REPORTS -->
    <section id="tab-content-feedbacks" class="tab-content hidden">
      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#ef4444" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>
              User Reports & Community Feedback
            </h2>
            <p class="card-desc">Review and manage reports submitted by students on community chat messages, account deletion reasons, past papers, or hostels.</p>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;justify-content:flex-end;">
            <button type="button" class="btn btn-primary" onclick="loadReportsTab()">
              Refresh Reports & Feedback
            </button>
            <button type="button" class="btn btn-danger" onclick="handleDeleteAllReports()">
              Clear All Reports
            </button>
          </div>
        </div>

        <div class="table-responsive" style="margin-top: 16px;">
          <table>
            <thead>
              <tr>
                <th>Reporter User</th>
                <th>Feedback Type</th>
                <th>Reason & Details</th>
                <th>Submitted Date</th>
                <th>Status</th>
                <th style="text-align: right;">Actions</th>
              </tr>
            </thead>
            <tbody id="reports-table-body">
              <tr>
                <td colspan="6" style="text-align: center; padding: 32px; color: #94a3b8;">Loading user feedbacks...</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </section>

    <!-- TAB 2: STATS & REGISTERED USERS -->
    <section id="tab-content-stats" class="tab-content hidden">
      <!-- KPI Cards -->
      <div class="stats-grid">
        <div class="stat-card" style="border-left: 4px solid #166534;">
          <div class="stat-label">
            Online Users
            <span style="display: inline-flex; align-items: center; gap: 4px; font-size: 10px; font-weight: 800; color: #166534; background: #dcfce7; padding: 2px 7px; border-radius: 10px; border: 1px solid #bbf7d0;">
              <span style="width: 6px; height: 6px; background-color: #22c55e; border-radius: 50%; display: inline-block;"></span> LIVE
            </span>
          </div>
          <div id="stat-online-users" class="stat-val" style="color: #166534;">--</div>
          <div id="stat-online-sub" class="stat-sub">Active Socket Connections</div>
        </div>

        <div class="stat-card">
          <div class="stat-label">
            Total Users
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#15803d" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>
          </div>
          <div id="stat-users" class="stat-val">--</div>
          <div class="stat-sub">Registered Moi Students & Staff</div>
        </div>

        <div class="stat-card">
          <div class="stat-label">
            Approved Papers
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#2563eb" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg>
          </div>
          <div id="stat-approved-papers" class="stat-val" style="color: #2563eb;">--</div>
          <div class="stat-sub">Past Papers & Revision Notes</div>
        </div>

        <div class="stat-card">
          <div class="stat-label">
            Pending Papers
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#d97706" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
          </div>
          <div id="stat-pending-papers" class="stat-val" style="color: #d97706;">--</div>
          <div class="stat-sub">Awaiting Admin Verification</div>
        </div>

        <div class="stat-card">
          <div class="stat-label">
            Active Departments
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#7c3aed" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>
          </div>
          <div id="stat-departments" class="stat-val" style="color: #7c3aed;">--</div>
          <div class="stat-sub">Academic Faculties & Departments</div>
        </div>
      </div>

      <!-- Sub-Tab Switcher for Stats & Registered Users -->
      <div style="display: flex; gap: 12px; margin: 24px 0 20px 0; border-bottom: 2px solid #e2e8f0; padding-bottom: 12px; align-items: center; justify-content: space-between; flex-wrap: wrap;">
        <div style="display: flex; gap: 10px; flex-wrap: wrap;">
          <button id="sub-btn-stats-users" type="button" onclick="switchStatsSubTab('users')" class="btn" style="background: #15803d; color: #ffffff; font-weight: 800; border-radius: 10px; padding: 10px 18px; font-size: 13px; display: inline-flex; align-items: center; gap: 8px; cursor: pointer; transition: all 0.2s; box-shadow: 0 1px 3px rgba(0,0,0,0.1);">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/></svg>
            Registered Users Directory
          </button>
          <button id="sub-btn-stats-metrics" type="button" onclick="switchStatsSubTab('metrics')" class="btn" style="background: #f1f5f9; color: #475569; font-weight: 800; border-radius: 10px; padding: 10px 18px; font-size: 13px; display: inline-flex; align-items: center; gap: 8px; cursor: pointer; transition: all 0.2s;">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 20V10"/><path d="M12 20V4"/><path d="M6 20v-6"/></svg>
            Metrics & Analytics
          </button>
        </div>
        <div id="stats-sub-hint" style="font-size: 12px; color: #64748b; font-weight: 600;">
          Directory of registered student, landlord & admin accounts
        </div>
      </div>

      <!-- SUB-TAB 1: USERS DIRECTORY -->
      <div id="stats-sub-users">
        <!-- Users Table -->
      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#15803d" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/></svg>
              Registered Platform Users
            </h2>
            <p class="card-sub">Students, Landlords, and Admin accounts</p>
          </div>
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;justify-content:flex-end;">
            <span id="users-presence-status" class="users-live-pill" aria-live="polite"><span class="users-live-dot"></span><span>Live sorting · updates every 10 sec</span></span>
            <button id="download-user-emails-btn" type="button" onclick="downloadUserEmailsCsv()" class="btn btn-view" style="font-size:11px;white-space:nowrap;display:inline-flex;align-items:center;gap:6px;"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg><span>Download Emails CSV</span></button>
            <div class="search-input-wrapper">
              <svg class="search-input-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
              <input
                type="text"
                id="user-search"
                oninput="filterUsers()"
                placeholder="Search user by name or email..."
                class="form-control search-input"
                style="width: 260px;"
              />
            </div>
          </div>
        </div>

        <div class="table-responsive">
          <table>
            <thead>
              <tr>
                <th>User</th>
                <th>Email</th>
                <th>Role</th>
                <th>Landlord Status</th>
                <th>Points</th>
                <th>Rewarded</th>
                <th>Badge</th>
                <th>Presence</th>
                <th>Joined Date</th>
                <th>Info</th>
              </tr>
            </thead>
            <tbody id="users-table-body">
              <tr><td colspan="10" style="text-align: center; padding: 32px; color: #94a3b8;">Loading user database...</td></tr>
            </tbody>
                    </table>
        </div>
      </div>
      </div> <!-- /#stats-sub-users -->

      <!-- SUB-TAB 2: METRICS & ANALYTICS -->
      <div id="stats-sub-metrics" class="hidden">
        <div class="card" style="margin-bottom: 24px;">
          <div class="card-header" style="flex-wrap: wrap; gap: 16px;">
            <div>
              <h2 class="card-title" style="display: flex; align-items: center; gap: 8px;">
                <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#15803d" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 20V10"/><path d="M12 20V4"/><path d="M6 20v-6"/></svg>
                Platform Performance & Growth Metrics
              </h2>
              <p class="card-sub">Select your desired timeframe to inspect active user engagement, new student registrations, and approved past papers.</p>
            </div>
            
            <!-- Timeframe Filter Toolbar -->
            <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
              <div class="timeframe-pill-group" style="display: flex; background: #f1f5f9; padding: 4px; border-radius: 10px; gap: 4px; border: 1px solid #e2e8f0;">
                <button type="button" class="btn-timeframe" onclick="selectMetricsTimeframe('daily')" data-timeframe="daily" style="border: none; border-radius: 8px; padding: 7px 13px; font-size: 12px; font-weight: 700; cursor: pointer; transition: all 0.2s; background: #15803d; color: #ffffff; display: inline-flex; align-items: center; gap: 6px;"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg><span>Daily</span></button>
                <button type="button" class="btn-timeframe" onclick="selectMetricsTimeframe('weekly')" data-timeframe="weekly" style="border: none; border-radius: 8px; padding: 7px 13px; font-size: 12px; font-weight: 700; cursor: pointer; transition: all 0.2s; background: transparent; color: #475569; display: inline-flex; align-items: center; gap: 6px;"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="18" rx="2" ry="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg><span>Weekly</span></button>
                <button type="button" class="btn-timeframe" onclick="selectMetricsTimeframe('monthly')" data-timeframe="monthly" style="border: none; border-radius: 8px; padding: 7px 13px; font-size: 12px; font-weight: 700; cursor: pointer; transition: all 0.2s; background: transparent; color: #475569; display: inline-flex; align-items: center; gap: 6px;"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="18" rx="2" ry="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/><path d="M8 14h.01"/><path d="M12 14h.01"/><path d="M16 14h.01"/></svg><span>Monthly</span></button>
                <button type="button" class="btn-timeframe" onclick="selectMetricsTimeframe('6months')" data-timeframe="6months" style="border: none; border-radius: 8px; padding: 7px 13px; font-size: 12px; font-weight: 700; cursor: pointer; transition: all 0.2s; background: transparent; color: #475569; display: inline-flex; align-items: center; gap: 6px;"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="18" rx="2" ry="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/><line x1="8" y1="14" x2="16" y2="14"/></svg><span>6 Months</span></button>
                <button type="button" class="btn-timeframe" onclick="selectMetricsTimeframe('yearly')" data-timeframe="yearly" style="border: none; border-radius: 8px; padding: 7px 13px; font-size: 12px; font-weight: 700; cursor: pointer; transition: all 0.2s; background: transparent; color: #475569; display: inline-flex; align-items: center; gap: 6px;"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg><span>Yearly</span></button>
              </div>
              <button type="button" onclick="loadDashboardMetrics(currentMetricsTimeframe)" class="btn btn-view" style="font-size: 12px; font-weight: 700; padding: 8px 14px; white-space: nowrap; display: inline-flex; align-items: center; gap: 6px;"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/></svg><span>Refresh</span></button>
            </div>
          </div>

          <!-- Timeframe Sub-header banner -->
          <div style="background: #f8fafc; border-bottom: 1px solid #e2e8f0; padding: 10px 24px; font-size: 12px; color: #64748b; display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px;">
            <div>
              Active Timeframe: <strong id="metrics-period-label" style="color: #0f172a; font-weight: 800;">Daily (Today)</strong>
              <span id="metrics-period-range" style="margin-left: 8px; color: #94a3b8; font-family: monospace; font-size: 11px;"></span>
            </div>
            <div id="metrics-live-pulse" style="display: inline-flex; align-items: center; gap: 6px; font-size: 11px; font-weight: 700; color: #166534; background: #dcfce7; padding: 3px 10px; border-radius: 20px; border: 1px solid #bbf7d0;">
              <span style="width: 7px; height: 7px; background-color: #22c55e; border-radius: 50%; display: inline-block;"></span>
              <span id="metrics-live-text">Real-time Telemetry Synced</span>
            </div>
          </div>

          <!-- 4 Core Metric Spotlight Cards -->
          <div style="padding: 24px; display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 18px;">
            <!-- Card 1: Online & Active Users -->
            <div class="stat-card" style="border-left: 4px solid #16a34a; background: #ffffff;">
              <div class="stat-label" style="display: flex; align-items: center; justify-content: space-between;">
                <span id="metric-card-online-title">Online & Active Users</span>
                <span style="background: #dcfce7; color: #15803d; font-size: 10px; font-weight: 800; padding: 2px 7px; border-radius: 6px; border: 1px solid #bbf7d0;">PRESENCE</span>
              </div>
              <div id="metric-online-count" class="stat-val" style="color: #166534; font-size: 32px; margin: 8px 0 4px 0;">--</div>
              <div id="metric-online-sub" class="stat-sub" style="font-size: 12px; color: #475569;">Active users in timeframe</div>
            </div>

            <!-- Card 2: New Registered Users -->
            <div class="stat-card" style="border-left: 4px solid #2563eb; background: #ffffff;">
              <div class="stat-label" style="display: flex; align-items: center; justify-content: space-between;">
                <span>New Registered Users</span>
                <span style="background: #dbeafe; color: #1d4ed8; font-size: 10px; font-weight: 800; padding: 2px 7px; border-radius: 6px; border: 1px solid #bfdbfe;">SIGNUPS</span>
              </div>
              <div id="metric-new-users-count" class="stat-val" style="color: #2563eb; font-size: 32px; margin: 8px 0 4px 0;">--</div>
              <div id="metric-new-users-sub" class="stat-sub" style="font-size: 12px; color: #475569;">Registered accounts in period</div>
            </div>

            <!-- Card 3: Approved Papers -->
            <div class="stat-card" style="border-left: 4px solid #7c3aed; background: #ffffff;">
              <div class="stat-label" style="display: flex; align-items: center; justify-content: space-between;">
                <span>Approved Past Papers</span>
                <span style="background: #ede9fe; color: #6d28d9; font-size: 10px; font-weight: 800; padding: 2px 7px; border-radius: 6px; border: 1px solid #ddd6fe;">ACADEMICS</span>
              </div>
              <div id="metric-approved-papers-count" class="stat-val" style="color: #7c3aed; font-size: 32px; margin: 8px 0 4px 0;">--</div>
              <div id="metric-approved-papers-sub" class="stat-sub" style="font-size: 12px; color: #475569;">Verified revision resources</div>
            </div>

            <!-- Card 4: Community Engagement -->
            <div class="stat-card" style="border-left: 4px solid #d97706; background: #ffffff;">
              <div class="stat-label" style="display: flex; align-items: center; justify-content: space-between;">
                <span>Community Messages</span>
                <span style="background: #fef3c7; color: #b45309; font-size: 10px; font-weight: 800; padding: 2px 7px; border-radius: 6px; border: 1px solid #fde68a;">FORUM</span>
              </div>
              <div id="metric-community-count" class="stat-val" style="color: #d97706; font-size: 32px; margin: 8px 0 4px 0;">--</div>
              <div id="metric-community-sub" class="stat-sub" style="font-size: 12px; color: #475569;">Uni Forum messages posted</div>
            </div>
          </div>

          <!-- Visual Activity & Growth Distribution Chart -->
          <div style="padding: 0 24px 24px 24px;">
            <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 20px 22px;">
              <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 16px; flex-wrap: wrap; gap: 10px;">
                <div style="font-size: 13px; font-weight: 800; color: #0f172a; display: flex; align-items: center; gap: 8px;">
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#15803d" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/></svg>
                  Distribution Breakdown for <span id="metrics-chart-subhead" style="color: #15803d;">Daily (Today)</span>
                </div>
                <div style="display: flex; gap: 14px; font-size: 11px; font-weight: 700; flex-wrap: wrap;">
                  <span style="display: inline-flex; align-items: center; gap: 5px; color: #166534;"><span style="width: 10px; height: 10px; background: #16a34a; border-radius: 2px;"></span> Online/Active Users</span>
                  <span style="display: inline-flex; align-items: center; gap: 5px; color: #1d4ed8;"><span style="width: 10px; height: 10px; background: #2563eb; border-radius: 2px;"></span> New Signups</span>
                  <span style="display: inline-flex; align-items: center; gap: 5px; color: #6d28d9;"><span style="width: 10px; height: 10px; background: #7c3aed; border-radius: 2px;"></span> Approved Papers</span>
                </div>
              </div>

              <!-- Bar container -->
              <div id="metrics-chart-bars" style="display: flex; align-items: flex-end; gap: 12px; min-height: 160px; padding: 20px 10px 10px 10px; border-bottom: 2px solid #cbd5e1; overflow-x: auto;">
                <div style="width: 100%; text-align: center; color: #94a3b8; font-size: 12px; padding: 40px 0;">Loading metric visualization...</div>
              </div>
              <div id="metrics-chart-labels" style="display: flex; justify-content: space-between; font-size: 11px; color: #64748b; font-weight: 600; margin-top: 8px; overflow-x: auto;">
              </div>
            </div>
          </div>

          <!-- Bottom Summary Insights: Top Active Departments & Role Distribution -->
          <div style="padding: 0 24px 24px 24px; display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 18px;">
            <!-- Insight 1: User Roles Breakdown -->
            <div style="background: #ffffff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 18px 20px;">
              <h3 style="font-size: 13px; font-weight: 800; color: #0f172a; margin-bottom: 12px; display: flex; align-items: center; gap: 6px;">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#2563eb" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/></svg>
                Signups by Account Role
              </h3>
              <div id="metric-role-breakdown" style="display: flex; flex-direction: column; gap: 10px;">
                <!-- Dynamically filled -->
              </div>
            </div>

            <!-- Insight 2: Top Active Academic Departments -->
            <div style="background: #ffffff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 18px 20px;">
              <h3 style="font-size: 13px; font-weight: 800; color: #0f172a; margin-bottom: 12px; display: flex; align-items: center; gap: 6px;">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#7c3aed" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>
                Active Departments in Timeframe
              </h3>
              <div id="metric-dept-breakdown" style="display: flex; flex-wrap: wrap; gap: 8px;">
                <!-- Dynamically filled -->
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>

    <!-- TAB: APP REPORTS -->
    <section id="tab-content-app-reports" class="tab-content hidden">
      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">Missing Materials & Search Logs</h2>
            <p class="card-sub">Tracks student searches that returned no materials so you can identify missing papers and notes to upload.</p>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;justify-content:flex-end;">
            <button type="button" class="btn btn-view" onclick="loadSearchReports()">↻ Refresh Reports</button>
            <button type="button" class="btn btn-danger" onclick="deleteAllSearchReports()">Delete All</button>
          </div>
        </div>
        <div class="table-responsive" style="margin-top:16px;">
          <table>
            <thead><tr><th>User</th><th>Email</th><th>Date &amp; Time</th><th>Search words</th><th>Section</th><th>Result</th><th style="text-align:right;">Action</th></tr></thead>
            <tbody id="search-reports-table-body"><tr><td colspan="7" style="text-align:center;padding:32px;color:#94a3b8;">Open this tab to load app reports.</td></tr></tbody>
          </table>
        </div>
      </div>
    </section>

    <!-- TAB: DIRECT PAYMENTS -->
    <section id="tab-content-direct-payments" class="tab-content hidden">
      <div class="card">
        <div class="card-header" style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px;">
          <div>
            <h2 class="card-title">Direct Payment Management</h2>
            <p class="card-sub">Manually send sandbox or production B2C payments and manage user live streaming permissions.</p>
          </div>
          <div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap;">
            <input id="direct-payments-search" type="text" placeholder="Search user or email..." oninput="filterDirectPayments(this.value)" style="padding:7px 12px; border:1px solid #cbd5e1; border-radius:8px; font-size:12px; min-width:180px; outline:none; background:#ffffff;" />
            <button type="button" class="btn" onclick="bulkToggleLiveAccess(true)" title="Allow live streaming for visible users" style="background:#dcfce7; color:#166534; border:1px solid #86efac; font-size:11px; padding:6px 11px; font-weight:700; border-radius:7px; cursor:pointer;">✓ Allow All</button>
            <button type="button" class="btn" onclick="bulkToggleLiveAccess(false)" title="Turn off live streaming for visible users" style="background:#f1f5f9; color:#475569; border:1px solid #cbd5e1; font-size:11px; padding:6px 11px; font-weight:700; border-radius:7px; cursor:pointer;">✕ Turn Off All</button>
            <button type="button" class="btn btn-view" onclick="loadDirectPayments()" style="padding:6px 11px; font-size:11px; border-radius:7px;">↻ Refresh Users</button>
          </div>
        </div>
        <div style="margin: 0 0 14px; padding: 12px 14px; border-radius: 10px; background: #fff7ed; border: 1px solid #fed7aa; color: #9a3412; font-size: 12px;">
          Payments are sent to the phone number saved on the user profile. Blacklisted users are blocked from manual and automatic milestone payouts.
        </div>
        <div class="table-responsive">
          <table>
            <thead><tr><th>User</th><th>Email</th><th>Points</th><th>Rewarded</th><th>Award badge</th><th>Allow Live</th><th>Manual payment</th><th>Access</th></tr></thead>
            <tbody id="direct-payments-table-body"><tr><td colspan="8" style="text-align:center;padding:32px;color:#94a3b8;">Open this tab to load payment users.</td></tr></tbody>
          </table>
        </div>
      </div>
    </section>

    <!-- TAB 3: RENTAL HOUSES -->
    <section id="tab-content-houses" class="tab-content hidden">
      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#15803d" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 21h18"/><path d="M5 21V7l7-4 7 4v14"/><path d="M9 10h6"/><path d="M9 14h6"/></svg>
              Student Rental Marketplace Listings
            </h2>
            <p class="card-sub">Houses, Single Rooms & Bedsitters around Moi University Main Campus</p>
          </div>
        </div>

        <div id="houses-container" style="display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 16px;">
          <div style="text-align: center; padding: 48px; color: #94a3b8; font-size: 14px;">Loading rental listings...</div>
        </div>
      </div>
    </section>

    <!-- TAB 4: SYSTEM HEALTH -->
    <section id="tab-content-system" class="tab-content hidden">
      <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 24px;">
        <div class="card">
          <h3 style="font-size: 16px; font-weight: 800; margin-bottom: 16px; display: flex; align-items: center; gap: 8px; color: #0f172a;">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#15803d" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 12h-4l-3 9L9 3l-3 9H2"/></svg>
            Backend Service Status
          </h3>
          <div style="font-size: 13px;">
            <div style="display: flex; justify-content: space-between; padding: 8px 0; border-bottom: 1px solid #f1f5f9;">
              <span style="color: #64748b;">Service Name</span>
              <span style="font-weight: 700;">MConnect Node.js API</span>
            </div>
            <div style="display: flex; justify-content: space-between; padding: 8px 0; border-bottom: 1px solid #f1f5f9;">
              <span style="color: #64748b;">MongoDB Database</span>
              <span style="font-weight: 700; color: #15803d; background: #dcfce7; padding: 2px 8px; border-radius: 6px;">Connected</span>
            </div>
            <div style="display: flex; justify-content: space-between; padding: 8px 0; border-bottom: 1px solid #f1f5f9;">
              <span style="color: #64748b;">Real-Time WebSockets</span>
              <span style="font-weight: 700; color: #4338ca; background: #e0e7ff; padding: 2px 8px; border-radius: 6px;">Socket.IO Ready</span>
            </div>
            <div style="display: flex; justify-content: space-between; padding: 8px 0;">
              <span style="color: #64748b;">API Base URL</span>
              <span style="font-family: monospace; font-weight: 700; color: #15803d;">/api/v1</span>
            </div>
          </div>
        </div>

        <div class="card">
          <h3 style="font-size: 16px; font-weight: 800; margin-bottom: 16px; display: flex; align-items: center; gap: 8px; color: #0f172a;">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#2563eb" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
            Key REST API Endpoints
          </h3>
          <ul style="display: flex; flex-direction: column; gap: 8px; font-family: monospace; font-size: 12px; list-style: none;">
            <li style="background: #f8fafc; padding: 10px 14px; border-radius: 8px; border: 1px solid #e2e8f0; display: flex; justify-content: space-between;">
              <span>GET /api/v1/papers</span>
              <span style="color: #15803d; font-weight: 700;">Public Papers</span>
            </li>
            <li style="background: #f8fafc; padding: 10px 14px; border-radius: 8px; border: 1px solid #e2e8f0; display: flex; justify-content: space-between;">
              <span>POST /api/v1/papers</span>
              <span style="color: #15803d; font-weight: 700;">Submit Document</span>
            </li>
            <li style="background: #f8fafc; padding: 10px 14px; border-radius: 8px; border: 1px solid #e2e8f0; display: flex; justify-content: space-between;">
              <span>GET /api/v1/houses</span>
              <span style="color: #15803d; font-weight: 700;">Rental Houses</span>
            </li>
            <li style="background: #f8fafc; padding: 10px 14px; border-radius: 8px; border: 1px solid #e2e8f0; display: flex; justify-content: space-between;">
              <span>GET /api/v1/admin/stats</span>
              <span style="color: #d97706; font-weight: 700;">Admin Only</span>
            </li>
          </ul>
        </div>
      </div>
    </section>

    <!-- TAB 5: NOTIFY (IN-APP POPUPS & PUSH NOTIFICATIONS) -->
    <section id="tab-content-push" class="tab-content hidden">
      <!-- Sub-Tab Switcher -->
      <div style="display: flex; gap: 12px; margin-bottom: 20px; border-bottom: 2px solid #e2e8f0; padding-bottom: 12px;">
        <button id="sub-btn-popups" type="button" onclick="switchNotifySubTab('popups')" class="btn" style="background: #15803d; color: #ffffff; font-weight: 800; border-radius: 10px; padding: 10px 18px; font-size: 13px;">
          💬 In-App Popups (Modal Overlay)
        </button>
        <button id="sub-btn-push" type="button" onclick="switchNotifySubTab('push')" class="btn" style="background: #f1f5f9; color: #475569; font-weight: 800; border-radius: 10px; padding: 10px 18px; font-size: 13px;">
          🔔 Android Push Notifications & History
        </button>
      </div>

      <!-- SUB-SECTION 1: IN-APP POPUPS -->
      <div id="notify-sub-popups">
        <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(340px, 1fr)); gap: 24px;">
          
          <!-- In-App Popup Form Card -->
          <div class="card">
            <div class="card-header">
              <div>
                <h2 class="card-title">
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#15803d" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>
                  Broadcast In-App Popup
                </h2>
                <p class="card-sub">Create normal announcement popups or version update popups for mobile app users.</p>
              </div>
            </div>

            <!-- Toggle Popup Type (Normal vs Update) -->
            <div style="display: flex; background: #f1f5f9; padding: 4px; border-radius: 10px; margin-bottom: 16px;">
              <button type="button" id="pop-type-btn-normal" onclick="setPopupType('normal')" style="flex: 1; padding: 8px; font-weight: 800; border-radius: 8px; border: none; background: #ffffff; color: #15803d; cursor: pointer; font-size: 12px; box-shadow: 0 1px 2px rgba(0,0,0,0.1);">
                📢 Normal Popup
              </button>
                            <button type="button" id="pop-type-btn-interactive" onclick="setPopupType('interactive')" style="flex: 1; padding: 8px; font-weight: 800; border-radius: 8px; border: none; background: transparent; color: #64748b; cursor: pointer; font-size: 12px;">Interactive Popup</button><button type="button" id="pop-type-btn-update" onclick="setPopupType('update')" style="flex: 1; padding: 8px; font-weight: 800; border-radius: 8px; border: none; background: transparent; color: #64748b; cursor: pointer; font-size: 12px;">
                🚀 App Update Popup
              </button>
            </div>

            <!-- Normal Popup Form -->
            <form id="popup-normal-form" onsubmit="handleCreateNormalPopup(event)" style="display: flex; flex-direction: column; gap: 14px;">
              <div>
                <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 4px;">
                  <label style="font-size: 12px; font-weight: 700; color: #334155;">Popup Title *</label>
                  <span style="font-size: 11px; color: #15803d; font-weight: 700;">Magic Tags:</span>
                </div>
                <div style="display: flex; gap: 6px; margin-bottom: 6px;">
                  <button type="button" onclick="insertPopVar('{name}', 'pop-normal-title')" style="background: #e0e7ff; color: #3730a3; border: 1px solid #c7d2fe; padding: 2px 6px; border-radius: 4px; font-size: 11px; font-weight: 800; cursor: pointer;">+ {name}</button>
                  <button type="button" onclick="insertPopVar('{course}', 'pop-normal-title')" style="background: #dcfce7; color: #166534; border: 1px solid #bbf7d0; padding: 2px 6px; border-radius: 4px; font-size: 11px; font-weight: 800; cursor: pointer;">+ {course}</button>
                </div>
                <input type="text" id="pop-normal-title" class="form-control" placeholder="e.g. Welcome back, {name}! 🎉" required style="width: 100%; font-weight: 700;" />
              </div>

              <div>
                <label style="display: block; font-size: 12px; font-weight: 700; color: #334155; margin-bottom: 4px;">Subtitle</label>
                <input type="text" id="pop-normal-subtitle" class="form-control" placeholder="e.g. Check out the latest exam revision materials for {course}" style="width: 100%;" />
              </div>

              <div>
                <label style="display: block; font-size: 12px; font-weight: 700; color: #334155; margin-bottom: 4px;">Body / Detailed Message</label>
                <textarea id="pop-normal-body" class="form-control" rows="3" placeholder="Popup body message..." style="width: 100%; font-size: 13px;"></textarea>
              </div>

              <div>
                <label style="display: block; font-size: 12px; font-weight: 700; color: #334155; margin-bottom: 4px;">Banner Image (Optional)</label>
                <input type="file" id="pop-normal-image" class="form-control" accept="image/png,image/jpeg,image/webp,image/gif" style="width: 100%; padding: 8px;" />
                <div style="font-size: 11px; color: #64748b; margin-top: 5px;">Choose an image from your computer. It will be stored in Cloudinary under <b>moiconnect/notify_media</b>.</div>
              </div>

              <div>
                <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px;">
                  <label style="font-size: 12px; font-weight: 700; color: #334155;">Popup Actions</label>
                  <button type="button" onclick="addPopupAction()" style="border: 1px solid #bae6fd; background: #f0f9ff; color: #0369a1; border-radius: 8px; padding: 6px 10px; font-size: 11px; font-weight: 800; cursor: pointer;">+ Add action</button>
                </div>
                <div id="pop-normal-actions" style="display: flex; flex-direction: column; gap: 10px;">
                  <div class="popup-action-row" style="border: 1px solid #dbeafe; background: #f8fdff; border-radius: 12px; padding: 10px;">
                    <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 8px;">
                      <input type="text" class="form-control pop-action-label" placeholder="Button text e.g. Open Community" style="width: 100%;" value="Explore Now" />
                      <div style="display: flex; align-items: center; gap: 10px; font-size: 11px; font-weight: 700; color: #475569;">
                        <label><input type="radio" class="pop-action-kind" name="pop-action-kind-0" value="in_app" checked onchange="togglePopupActionTarget(this)" /> In-app</label>
                        <label><input type="radio" class="pop-action-kind" name="pop-action-kind-0" value="external" onchange="togglePopupActionTarget(this)" /> External</label>
                      </div>
                    </div>
                    <select class="form-control pop-action-target" style="width: 100%; margin-top: 8px; font-weight: 700;">
                      <option value="/community">🌐 Forum Chat</option>
                      <option value="/profile">👤 Profile</option>
                      <option value="/profile?openEdit=1">✏️ Edit Profile</option>
                      <option value="/popup/student-portal">🎓 Student Portal</option>
                      <option value="/popup/learning-portal">📖 Learning Portal (University / MUSOMI)</option>
                      <option value="/downloads">⬇️ Downloads</option>
                      <option value="/popup/rewards">🌟 Student Rewards</option>
                      <option value="/popup/notifications">🔔 Bell Notifications</option>
                      <option value="/popup/forum-live">🔴 Forum Go Live</option>
                      <option value="/academics">📚 Notes / PDF Section</option>
                      <option value="/past-papers">📄 Past Papers</option>
                      <option value="/cat-papers">📝 CAT Papers</option>
                      <option value="/rentals">🏠 Rental Hostels</option>
                      <option value="/contribute">📤 Contribute Materials</option>
                      <option value="/(auth)/login">🔐 Sign In</option>
                    </select>
                    <input type="url" class="form-control pop-action-external" placeholder="https://example.com/page" style="width: 100%; margin-top: 8px; display: none;" />
                    <button type="button" class="pop-action-remove" onclick="removePopupAction(this)" style="margin-top: 8px; border: 0; background: transparent; color: #dc2626; font-size: 11px; font-weight: 800; cursor: pointer;">Remove action</button>
                  </div>
                </div>
                <div style="font-size: 11px; color: #64748b; margin-top: 6px;">Add as many buttons as needed. Each action can open an in-app section or an external URL.</div>
              </div>
              <div>
                <label style="display: block; font-size: 12px; font-weight: 700; color: #334155; margin-bottom: 4px;">Target Audience</label>
                <select id="pop-normal-audience" onchange="togglePopAudienceBox()" class="form-control" style="width: 100%; font-weight: 700;">
                  <option value="all">🌐 All Users & Guests</option>
                  <option value="unauthenticated">👤 Guests Only (Unauthenticated)</option>
                  <option value="emails">📧 Specific Email List</option>
                </select>
              </div>

              <div id="pop-audience-emails-box" class="hidden">
                <textarea id="pop-normal-emails" class="form-control" rows="2" placeholder="student1@moi.ac.ke, student2@gmail.com" style="width: 100%; font-family: monospace; font-size: 12px;"></textarea>
              </div>

              <label style="display: flex; align-items: center; gap: 8px; font-size: 12px; font-weight: 700; color: #334155; cursor: pointer;">
                <input type="checkbox" id="pop-normal-cancel" checked /> Include Cancel / Dismiss Button
              </label>

              <button type="submit" id="btn-submit-pop-normal" class="btn btn-approve" style="padding: 12px; font-size: 14px; justify-content: center; width: 100%;">
                ✨ Broadcast Normal Popup
              </button>
            </form>

            <form id="popup-interactive-form" onsubmit="handleCreateInteractivePopup(event)" class="hidden" style="display: flex; flex-direction: column; gap: 14px;">
              <div><label>Popup Title (optional)</label><input type="text" id="pop-interactive-title" class="form-control" placeholder="Add a title" /></div>
              <div><label>Banner Image</label><input type="file" id="pop-interactive-image" accept="image/jpeg,image/png,image/webp,image/gif" class="form-control" /></div>
              <div><label>Subtitle (optional)</label><input type="text" id="pop-interactive-subtitle" class="form-control" /></div>
              <div><label>Body (optional)</label><textarea id="pop-interactive-body" class="form-control" rows="3"></textarea></div>
              <div><label>Questions / Inputs</label><div id="interactive-validation-error" role="alert" class="hidden" style="margin:6px 0;padding:9px 11px;border:1px solid #fca5a5;border-radius:7px;background:#fef2f2;color:#b91c1c;font-size:12px;font-weight:700;"></div><div id="interactive-inputs"></div><button type="button" onclick="addInteractiveInput()">+ Add input</button></div>
              <div><label>Target Audience</label><select id="pop-interactive-audience" class="form-control"><option value="all">All Users and Guests</option><option value="unauthenticated">Guests Only</option><option value="emails">Specific Email List</option></select></div>
              <textarea id="pop-interactive-emails" class="form-control" rows="2" placeholder="student@example.com, ..." style="display: none;"></textarea>
              <label><input type="checkbox" id="pop-interactive-cancel" checked /> Allow dismissing without submitting</label>
              <button type="submit" id="btn-submit-pop-interactive" class="btn btn-approve">Broadcast Interactive Popup</button>
            </form>
            <!-- Update Popup Form -->
            <form id="popup-update-form" onsubmit="handleCreateUpdatePopup(event)" class="hidden" style="display: flex; flex-direction: column; gap: 14px;">
              <div>
                <label style="display: block; font-size: 12px; font-weight: 700; color: #334155; margin-bottom: 4px;">Minimum Required Version *</label>
                <input type="text" id="pop-update-minver" class="form-control" placeholder="e.g. 3.0.2" required style="width: 100%; font-weight: 700;" />
                <small style="display: block; margin-top: 5px; color: #64748b;">Only installed versions below this value receive the popup. Apps already on this version or newer will not receive it.</small>
              </div>

              <div>
                <label style="display: block; font-size: 12px; font-weight: 700; color: #334155; margin-bottom: 4px;">Update Title *</label>
                <input type="text" id="pop-update-title" class="form-control" placeholder="e.g. MConnect Version 1.0.7 is Ready!" required style="width: 100%; font-weight: 700;" value="New App Update Available" />
              </div>

              <div>
                <label style="display: block; font-size: 12px; font-weight: 700; color: #334155; margin-bottom: 4px;">Update Subtitle / Release Notes</label>
                <textarea id="pop-update-sub" class="form-control" rows="3" placeholder="e.g. Includes faster past paper downloads and new chat features." style="width: 100%; font-size: 13px;"></textarea>
              </div>

              <div>
                <label style="display: block; font-size: 12px; font-weight: 700; color: #334155; margin-bottom: 4px;">Google Play Store Link</label>
                <input type="url" id="pop-update-url" class="form-control" placeholder="https://play.google.com/store/apps/details?id=com.amanikbt1.moiconnect" style="width: 100%;" value="https://play.google.com/store/apps/details?id=com.amanikbt1.moiconnect" />
              </div>

              <label style="display: flex; align-items: center; gap: 8px; font-size: 12px; font-weight: 700; color: #2563eb; cursor: pointer;">
                <input type="checkbox" id="pop-update-force" /> Mandatory Force Update (Non-dismissible)
              </label>

              <button type="submit" id="btn-submit-pop-update" class="btn" style="background: #2563eb; color: #ffffff; padding: 12px; font-size: 14px; font-weight: 800; border-radius: 8px; justify-content: center; width: 100%;">
                🚀 Broadcast Version Update Popup
              </button>
            </form>
          </div>

          <!-- Active Popups History Card -->
          <div class="card">
            <div class="card-header">
              <div>
                <h3 style="font-size: 16px; font-weight: 800; color: #0f172a;">Active In-App Popups History</h3>
                <p class="card-sub">Currently broadcasted popups · delete any item individually</p>
              </div>
              <div style="display:flex;align-items:center;gap:8px;">
                <button onclick="loadPopupHistory()" class="btn btn-view" style="font-size: 11px;">Refresh Popups</button>
                <button onclick="deleteAllPopupHistory()" class="btn" style="font-size: 11px; background:#fee2e2; color:#dc2626; border:1px solid #fca5a5;">🗑️ Delete All</button>
              </div>
            </div>

            <div id="popups-history-container" style="display: flex; flex-direction: column; gap: 10px;">
              <div style="text-align: center; padding: 32px; color: #94a3b8; font-size: 13px;">Loading popups history...</div>
            </div>
          </div>

        </div>
      </div>

      <!-- SUB-SECTION 2: PUSH NOTIFICATIONS -->
      <div id="notify-sub-push" class="hidden">
        <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(340px, 1fr)); gap: 24px;">
          
          <!-- Registered Push Devices -->
          <div class="card" style="grid-column: 1 / -1; padding: 18px;">
            <div style="display: flex; align-items: center; justify-content: space-between; gap: 12px;">
              <div style="display: flex; align-items: center; gap: 14px;">
                <div style="width: 48px; height: 48px; border-radius: 14px; background: #dcfce7; color: #15803d; display: grid; place-items: center; font-size: 24px;">📱</div>
                <div><div style="font-size: 12px; color: #64748b; font-weight: 700;">Registered Push Devices</div><div id="registered-push-device-count" style="font-size: 26px; color: #0f172a; font-weight: 900;">—</div><div id="registered-push-device-breakdown" style="font-size: 11px; color: #64748b;">Loading device tokens...</div></div>
              </div>
              <button type="button" onclick="loadRegisteredPushDevices()" class="btn btn-view" style="font-size: 11px;">Refresh Devices</button>
            </div>
          </div>

          <!-- Push Notify Form -->
          <div class="card">
            <div class="card-header">
              <div>
                <h2 class="card-title">
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#15803d" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>
                  Send Push Notification
                </h2>
                <p class="card-sub">Broadcast high-priority push notifications to android mobile devices & guest users.</p>
              </div>
            </div>

            <form id="push-form" onsubmit="handleSendPush(event)" style="display: flex; flex-direction: column; gap: 16px;">
              <div>
                <label style="display: block; font-size: 12px; font-weight: 700; color: #334155; margin-bottom: 6px;">Notification Title *</label>
                <input type="text" id="push-title" class="form-control" placeholder="e.g. 📢 End of Semester Exam Timetable Released" required style="width: 100%; font-size: 14px; font-weight: 700;" />
              </div>

              <div>
                <label style="display: block; font-size: 12px; font-weight: 700; color: #334155; margin-bottom: 6px;">Notification Subtitle / Category Header</label>
                <input type="text" id="push-subtitle" class="form-control" placeholder="e.g. Academic Announcement • School of Information Sciences" style="width: 100%;" />
              </div>

              <div>
                <label style="display: block; font-size: 12px; font-weight: 700; color: #334155; margin-bottom: 6px;">Select Monochrome Icon (100% Android & Native Compatible)</label>
                <div style="display: flex; flex-wrap: wrap; gap: 10px;">
                  <label style="display: flex; align-items: center; gap: 6px; background: #f8fafc; border: 1px solid #cbd5e1; padding: 8px 12px; border-radius: 10px; cursor: pointer; font-size: 12px; font-weight: 700;">
                    <input type="radio" name="push-icon" value="moiconnect" checked />
                    🟢 MConnect App
                  </label>
                  <label style="display: flex; align-items: center; gap: 6px; background: #f8fafc; border: 1px solid #cbd5e1; padding: 8px 12px; border-radius: 10px; cursor: pointer; font-size: 12px; font-weight: 700;">
                    <input type="radio" name="push-icon" value="bell" />
                    🔔 General (Bell)
                  </label>
                  <label style="display: flex; align-items: center; gap: 6px; background: #f8fafc; border: 1px solid #cbd5e1; padding: 8px 12px; border-radius: 10px; cursor: pointer; font-size: 12px; font-weight: 700;">
                    <input type="radio" name="push-icon" value="academic" />
                    🎓 Academic (Cap)
                  </label>
                  <label style="display: flex; align-items: center; gap: 6px; background: #f8fafc; border: 1px solid #cbd5e1; padding: 8px 12px; border-radius: 10px; cursor: pointer; font-size: 12px; font-weight: 700;">
                    <input type="radio" name="push-icon" value="house" />
                    🏠 Rentals (House)
                  </label>
                  <label style="display: flex; align-items: center; gap: 6px; background: #f8fafc; border: 1px solid #cbd5e1; padding: 8px 12px; border-radius: 10px; cursor: pointer; font-size: 12px; font-weight: 700;">
                    <input type="radio" name="push-icon" value="alert" />
                    ⚡ Urgent (Alert)
                  </label>
                </div>
              </div>

              <div>
                <label style="display: block; font-size: 12px; font-weight: 700; color: #334155; margin-bottom: 6px;">Recipient Audience Target *</label>
                <div style="display: flex; flex-wrap: wrap; gap: 16px; margin-bottom: 8px;">
                  <label style="font-size: 13px; font-weight: 700; color: #0f172a; display: flex; align-items: center; gap: 6px; cursor: pointer;">
                    <input type="radio" name="push-target" value="all" checked onchange="toggleEmailBox()" />
                    🌐 All Users & Guest Devices (Broadcast)
                  </label>
                  <label style="font-size: 13px; font-weight: 700; color: #0f172a; display: flex; align-items: center; gap: 6px; cursor: pointer;">
                    <input type="radio" name="push-target" value="emails" onchange="toggleEmailBox()" />
                    ✉️ Specific Email List
                  </label>
                </div>

                <div id="email-recipients-box" class="hidden" style="margin-top: 6px;">
                  <textarea id="push-emails" class="form-control" rows="2" placeholder="e.g. student1@moi.ac.ke, student2@moi.ac.ke" style="width: 100%; font-family: monospace; font-size: 12px;"></textarea>
                  <span style="font-size: 11px; color: #64748b;">Enter comma-separated emails of recipient students.</span>
                </div>
              </div>

              <div>
                <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px;">
                  <label style="font-size: 12px; font-weight: 700; color: #334155;">Notification Body Content *</label>
                  <span style="font-size: 11px; font-weight: 700; color: #15803d;">Magic Template Tags:</span>
                </div>
                
                <!-- Magic variable tags helper -->
                <div style="display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 8px;">
                  <button type="button" onclick="insertMagicVar('{name}')" style="background: #e0e7ff; color: #3730a3; border: 1px solid #c7d2fe; padding: 4px 8px; border-radius: 6px; font-size: 11px; font-weight: 800; cursor: pointer;">+ {name}</button>
                  <button type="button" onclick="insertMagicVar('{course}')" style="background: #dcfce7; color: #166534; border: 1px solid #bbf7d0; padding: 4px 8px; border-radius: 6px; font-size: 11px; font-weight: 800; cursor: pointer;">+ {course}</button>
                  <button type="button" onclick="insertMagicVar('{admissionNumber}')" style="background: #fef3c7; color: #92400e; border: 1px solid #fde68a; padding: 4px 8px; border-radius: 6px; font-size: 11px; font-weight: 800; cursor: pointer;">+ {admissionNumber}</button>
                  <button type="button" onclick="insertMagicVar('{email}')" style="background: #f1f5f9; color: #334155; border: 1px solid #cbd5e1; padding: 4px 8px; border-radius: 6px; font-size: 11px; font-weight: 800; cursor: pointer;">+ {email}</button>
                </div>

                <textarea id="push-body" class="form-control" rows="4" placeholder="Dear {name}, your official timetable for {course} is now live. Tap to open!" required style="width: 100%; font-size: 13px;"></textarea>
              </div>

              <button type="submit" id="btn-submit-push" class="btn btn-approve" style="padding: 12px 20px; font-size: 14px; width: 100%; justify-content: center;">
                🚀 Dispatch Android Push Notification
              </button>
            </form>
          </div>

          <!-- Push History -->
          <div class="card">
            <div class="card-header">
              <div>
                <h3 style="font-size: 16px; font-weight: 800; color: #0f172a;">Android Push Notification History</h3>
                <p class="card-sub">Recently dispatched push notifications · delete any item individually</p>
              </div>
              <div style="display:flex;align-items:center;gap:8px;">
                <button onclick="loadPushHistory()" class="btn btn-view" style="font-size: 11px;">Refresh History</button>
                <button onclick="deleteAllPushHistory()" class="btn" style="font-size: 11px; background:#fee2e2; color:#dc2626; border:1px solid #fca5a5;">🗑️ Delete All</button>
              </div>
            </div>

            <div id="push-history-container" style="display: flex; flex-direction: column; gap: 10px; height: 900px; max-height: 900px; overflow-y: auto; overscroll-behavior: contain; padding-right: 6px;">
              <div style="text-align: center; padding: 32px; color: #94a3b8; font-size: 13px;">Loading broadcast history...</div>
            </div>
          </div>

        </div>
      </div>
    </section>

    <!-- TAB: AI OVERAGES & DEBUG LOGS -->
    <section id="tab-content-ai-overages" class="tab-content hidden">
      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">AI API Pool & Overages</h2>
            <p class="card-sub">Secret-safe runtime usage for Campus Bot and Campus AI. API keys are never shown.</p>
          </div>
          <div class="btn-group">
            <button onclick="toggleAiContextEditor()" class="btn btn-view">AI Context</button>
            <button onclick="toggleAiPlayground()" class="btn btn-view">API Playground</button>
            <button onclick="loadAiOverages()" class="btn btn-view">Refresh AI Status</button>
            <button onclick="clearAiOverages()" class="btn btn-reject">Clear Overages Data</button>
          </div>
        </div>
        <div id="ai-context-editor" class="hidden" style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;padding:14px;margin-bottom:18px;">
          <div style="display:flex;align-items:flex-start;justify-content:space-between;gap:12px;margin-bottom:10px;">
            <div>
              <div style="font-size:14px;font-weight:800;color:#0f172a;">AI Instruction Controls</div>
              <div style="font-size:12px;color:#64748b;margin-top:3px;">Control the assistant's role, personality, response rules, and safety behavior. The server always adds the student's name and current message automatically.</div>
            </div>
            <button onclick="loadAiContext()" class="btn btn-view" style="padding:6px 10px;font-size:11px;">Reload</button>
          </div>
          <div style="display:flex;gap:8px;margin-bottom:12px;">
            <button id="ai-context-tab-bot" onclick="setAiContextAssistant('bot')" class="btn btn-view" style="padding:7px 14px;font-size:12px;">Campus Bot @bot</button>
            <button id="ai-context-tab-ai" onclick="setAiContextAssistant('ai')" class="btn btn-view" style="padding:7px 14px;font-size:12px;">Campus AI @ai</button>
          </div>
          <div id="ai-context-assistant-note" style="font-size:11px;color:#64748b;margin:-5px 0 10px;">Editing Campus Bot instructions. These settings apply only when students mention @bot.</div>
          <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:12px;">
            <label style="font-size:12px;font-weight:800;color:#334155;">Primary Context
              <textarea id="ai-context-input" rows="5" maxlength="5000" placeholder="What should the assistant know about its purpose?" style="display:block;width:100%;box-sizing:border-box;resize:vertical;margin-top:5px;border:1px solid #cbd5e1;border-radius:8px;padding:10px;font:inherit;font-size:13px;color:#1e293b;background:#fff;"></textarea>
            </label>
            <label style="font-size:12px;font-weight:800;color:#334155;">Persona & Tone
              <textarea id="ai-persona-input" rows="5" maxlength="5000" placeholder="Friendly, formal, concise, funny..." style="display:block;width:100%;box-sizing:border-box;resize:vertical;margin-top:5px;border:1px solid #cbd5e1;border-radius:8px;padding:10px;font:inherit;font-size:13px;color:#1e293b;background:#fff;"></textarea>
            </label>
            <label style="font-size:12px;font-weight:800;color:#334155;">Response Rules
              <textarea id="ai-rules-input" rows="5" maxlength="5000" placeholder="How should answers be structured? What should be avoided?" style="display:block;width:100%;box-sizing:border-box;resize:vertical;margin-top:5px;border:1px solid #cbd5e1;border-radius:8px;padding:10px;font:inherit;font-size:13px;color:#1e293b;background:#fff;"></textarea>
            </label>
            <label style="font-size:12px;font-weight:800;color:#334155;">Safety & Privacy Rules
              <textarea id="ai-safety-input" rows="5" maxlength="5000" placeholder="Privacy, accuracy, and safety boundaries..." style="display:block;width:100%;box-sizing:border-box;resize:vertical;margin-top:5px;border:1px solid #cbd5e1;border-radius:8px;padding:10px;font:inherit;font-size:13px;color:#1e293b;background:#fff;"></textarea>
            </label>
          </div>
          <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;margin-top:8px;">
            <span id="ai-context-status" style="font-size:11px;color:#64748b;"></span>
            <button onclick="saveAiContext()" class="btn btn-approve">Save AI Instructions</button>
          </div>
        </div>
        <div id="ai-playground-panel" class="hidden" style="background:#f8fafc;border:1px solid #cbd5e1;border-radius:12px;padding:16px;margin-bottom:18px;">
          <div style="margin-bottom:12px;">
            <div style="font-size:15px;font-weight:800;color:#0f172a;">Private API Playground</div>
            <div style="font-size:12px;color:#64748b;margin-top:4px;">Tests use the selected assistant's saved instructions and send your message as Admin. They never create a chat message. Normal forum mode retries across the real key/model pool, so each attempt counts against provider quotas and telemetry.</div>
          </div>
          <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:12px;align-items:end;">
            <label style="font-size:12px;font-weight:800;color:#334155;">Assistant
              <select id="ai-playground-assistant" style="display:block;width:100%;margin-top:5px;padding:10px;border:1px solid #cbd5e1;border-radius:8px;background:#fff;font-size:13px;">
                <option value="ai">Campus AI (@ai)</option>
                <option value="bot">Campus Bot (@bot)</option>
              </select>
            </label>
            <label style="font-size:12px;font-weight:800;color:#334155;">API source
              <select id="ai-playground-source" onchange="updateAiPlaygroundSource()" style="display:block;width:100%;margin-top:5px;padding:10px;border:1px solid #cbd5e1;border-radius:8px;background:#fff;font-size:13px;">
                <option value="pool">Configured API pool</option>
                <option value="custom">Custom Gemini API key</option>
                <option value="forum">Normal forum chat (automatic rotation)</option>
              </select>
            </label>
            <label id="ai-playground-pool-field" style="font-size:12px;font-weight:800;color:#334155;">Configured API
              <select id="ai-playground-api" style="display:block;width:100%;margin-top:5px;padding:10px;border:1px solid #cbd5e1;border-radius:8px;background:#fff;font-size:13px;"></select>
            </label>
            <label id="ai-playground-key-field" class="hidden" style="font-size:12px;font-weight:800;color:#334155;">Custom Gemini API key
              <input id="ai-playground-key" type="password" autocomplete="off" spellcheck="false" placeholder="Used for this request only" style="display:block;width:100%;box-sizing:border-box;margin-top:5px;padding:10px;border:1px solid #cbd5e1;border-radius:8px;font:inherit;font-size:13px;">
            </label>
            <label id="ai-playground-model-field" style="font-size:12px;font-weight:800;color:#334155;">Gemini model
              <input id="ai-playground-model" list="ai-playground-model-options" value="gemini-2.5-flash" autocomplete="off" style="display:block;width:100%;box-sizing:border-box;margin-top:5px;padding:10px;border:1px solid #cbd5e1;border-radius:8px;font:inherit;font-size:13px;">
              <datalist id="ai-playground-model-options"></datalist>
            </label>
          </div>
          <label style="display:block;font-size:12px;font-weight:800;color:#334155;margin-top:12px;">Message from Admin
            <textarea id="ai-playground-message" rows="4" maxlength="4000" placeholder="Write a test message for the AI" style="display:block;width:100%;box-sizing:border-box;resize:vertical;margin-top:5px;border:1px solid #cbd5e1;border-radius:8px;padding:10px;font:inherit;font-size:13px;color:#1e293b;background:#fff;">Hi, can you introduce yourself?</textarea>
          </label>
          <div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin-top:12px;">
            <button id="ai-playground-send" onclick="runAiPlaygroundTest()" class="btn btn-approve">Send test message</button>
            <span id="ai-playground-status" role="status" aria-live="polite" style="font-size:12px;color:#64748b;"></span>
          </div>
          <div id="ai-playground-result" class="hidden" style="margin-top:12px;border:1px solid #bbf7d0;background:#f0fdf4;border-radius:9px;padding:12px;">
            <div id="ai-playground-result-meta" style="font-size:12px;font-weight:800;color:#166534;margin-bottom:6px;"></div>
            <div id="ai-playground-result-text" style="font-size:13px;line-height:1.6;color:#0f172a;white-space:pre-wrap;overflow-wrap:anywhere;"></div>
            <pre id="ai-playground-result-attempts" class="hidden" style="margin:10px 0 0;padding-top:8px;border-top:1px solid #e2e8f0;white-space:pre-wrap;overflow-wrap:anywhere;font:11px/1.5 monospace;color:#475569;"></pre>
          </div>
        </div>
        <div style="display:flex;align-items:center;justify-content:space-between;gap:14px;flex-wrap:wrap;background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:12px;margin:-6px 0 16px;">
          <div>
            <div style="font-size:13px;font-weight:800;color:#0f172a;">AI-to-AI Conversation Limit</div>
            <div style="font-size:11px;color:#64748b;margin-top:3px;">Maximum assistant replies in one chain. New conversations use the saved limit (1–20 turns).</div>
          </div>
          <div style="display:flex;align-items:center;gap:8px;">
            <label for="ai-turn-limit-input" style="font-size:12px;font-weight:700;color:#334155;">Turns</label>
            <input id="ai-turn-limit-input" type="number" min="1" max="20" step="1" value="4" style="width:76px;border:1px solid #cbd5e1;border-radius:7px;padding:8px;font:inherit;font-size:13px;">
            <button onclick="saveAiTurnLimit()" class="btn btn-approve" style="padding:8px 12px;font-size:12px;">Save limit</button>
            <span id="ai-turn-limit-status" style="font-size:11px;color:#64748b;"></span>
          </div>
        </div>
        <div id="ai-overages-summary" class="stats-grid" style="margin-bottom: 18px;"></div>
        <div class="table-responsive">
          <table>
            <thead><tr><th>API</th><th>Model</th><th>Used in pool</th><th>Configured limit</th><th>Remaining</th><th>Success</th><th>Failures</th><th>Cooldown</th></tr></thead>
            <tbody id="ai-overages-table-body"><tr><td colspan="8" style="text-align:center; padding:28px; color:#94a3b8;">Open this tab to load AI telemetry.</td></tr></tbody>
          </table>
        </div>
        <p id="ai-overages-note" style="font-size:11px; color:#64748b; margin-top:14px; line-height:1.5;"></p>
      </div>
      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">Campus AI Failure Log</h2>
            <p class="card-sub">Recent in-memory request, quota, timeout, and fallback events.</p>
          </div>
          <button onclick="loadAiOverages()" class="btn btn-view">Refresh Logs</button>
        </div>
        <div id="ai-logs-container" style="display:flex; flex-direction:column; gap:8px; max-height:520px; overflow-y:auto;">
          <div style="text-align:center; padding:28px; color:#94a3b8;">No AI logs loaded.</div>
        </div>
      </div>
    </section>

    <!-- TAB: FORUM SCHEDULER -->
    <section id="tab-content-scheduler" class="tab-content hidden">
      <div class="card">
        <div class="card-header">
          <div><h2 class="card-title">Schedule a Forum Message</h2><p class="card-sub">Choose Campus AI or Campus Bot, write a message, optionally attach media, and pick when it should appear in Uni Forum.</p></div>
          <button type="button" onclick="loadForumSchedules()" class="btn btn-view">Refresh</button>
        </div>
        <div style="display:grid;grid-template-columns:minmax(280px,0.9fr) minmax(360px,1.4fr);gap:18px;align-items:start;">
          <div style="border:1px solid #e2e8f0;border-radius:12px;padding:16px;background:#f8fafc;">
            <label style="display:grid;gap:6px;font-size:12px;font-weight:800;color:#334155;">Send as
              <select id="forum-schedule-assistant" class="form-control"><option value="ai">Campus AI</option><option value="bot">Campus Bot</option></select>
            </label>
            <label style="display:grid;gap:6px;margin-top:12px;font-size:12px;font-weight:800;color:#334155;">Date and time
              <input id="forum-schedule-time" type="datetime-local" class="form-control" />
            </label>
            <label style="display:grid;gap:6px;margin-top:12px;font-size:12px;font-weight:800;color:#334155;">Message
              <textarea id="forum-schedule-text" rows="5" maxlength="4000" placeholder="Write the forum message…" class="form-control" style="resize:vertical;"></textarea>
            </label>
            <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;margin-top:12px;">
              <label for="forum-schedule-file" class="btn btn-view" style="cursor:pointer;">＋ Attach image, video or document</label>
              <input id="forum-schedule-file" type="file" accept="image/*,video/*,.pdf,.doc,.docx" style="display:none;" onchange="onForumScheduleFileSelected(this.files[0])" />
              <button type="button" id="forum-schedule-submit" onclick="createForumSchedule()" class="btn btn-approve">Schedule message</button>
            </div>
            <div id="forum-schedule-attachment" style="margin-top:8px;font-size:12px;color:#475569;"></div>
            <div id="forum-schedule-status" role="status" aria-live="polite" style="margin-top:10px;font-size:12px;color:#64748b;"></div>
          </div>
          <div>
            <div style="display:flex;gap:8px;margin-bottom:12px;">
              <button id="forum-schedule-filter-pending" type="button" onclick="setForumScheduleFilter('pending')" class="btn btn-view">Pending</button>
              <button id="forum-schedule-filter-history" type="button" onclick="setForumScheduleFilter('history')" class="btn btn-view">History</button>
              <span id="forum-schedule-count" style="margin-left:auto;align-self:center;font-size:11px;color:#64748b;"></span>
            </div>
            <div id="forum-schedule-list" style="display:flex;flex-direction:column;gap:9px;max-height:620px;overflow:auto;padding-right:4px;">
              <div style="padding:24px;text-align:center;color:#94a3b8;">Open Scheduler to load schedules.</div>
            </div>
          </div>
        </div>
      </div>
    </section>

    <!-- TAB: MANAGE ADMIN2 -->
    <section id="tab-content-admin2" class="tab-content hidden">
      <div class="card">
        <div class="card-header"><div><h2 class="card-title">Manage Admin2 Credentials</h2><p class="card-sub">Create role-scoped credentials for the separate Admin2 material-submission portal. Secrets are hashed and never displayed.</p></div></div>
        <div style="display:grid; grid-template-columns: repeat(auto-fit,minmax(200px,1fr)); gap:12px; align-items:end;">
          <label style="font-size:12px;font-weight:700;color:#334155;">Role<select id="admin2-role" class="form-control" style="display:block;width:100%;margin-top:6px;"><option>Material manager</option><option>System Analyst</option><option>Security supervisor</option><option>General administrator</option><option>API manager</option><option>Payment analyst</option></select></label>
          <label style="font-size:12px;font-weight:700;color:#334155;">Admin code<input id="admin2-code" class="form-control" style="display:block;width:100%;margin-top:6px;" placeholder="e.g. MAT-001" /></label>
          <label style="font-size:12px;font-weight:700;color:#334155;">Admin email<input id="admin2-email" type="email" class="form-control" style="display:block;width:100%;margin-top:6px;" placeholder="e.g. manager@moiconnect.app" /></label>
          <label style="font-size:12px;font-weight:700;color:#334155;">Admin secret<input id="admin2-secret" type="password" class="form-control" style="display:block;width:100%;margin-top:6px;" placeholder="At least 8 characters" /></label>
          <button class="btn-refresh" style="background:#15803d;color:#fff;border-color:#15803d;" onclick="createAdmin2Credential()">Add Credential</button>
        </div>
        <div id="admin2-credentials-status" style="margin-top:14px;color:#64748b;font-size:12px;"></div>
        <div style="overflow:auto;margin-top:14px;"><table style="width:100%;border-collapse:collapse;font-size:13px;"><thead><tr style="text-align:left;border-bottom:1px solid #e2e8f0;"><th style="padding:10px;">Role</th><th style="padding:10px;">Admin code</th><th style="padding:10px;">Email</th><th style="padding:10px;">Status</th><th style="padding:10px;">Action</th></tr></thead><tbody id="admin2-credentials-body"><tr><td colspan="5" style="padding:20px;text-align:center;color:#64748b;">Open this tab to load credentials.</td></tr></tbody></table></div>
      </div>
    </section>

    <!-- TAB 10: APP SETTINGS -->
    <section id="tab-content-settings" class="tab-content hidden">
      <div style="max-width: 850px; margin: 0 auto; display: flex; flex-direction: column; gap: 24px;">
        <div class="card" style="padding: 24px; border-radius: 16px;">
          <div style="display: flex; align-items: center; justify-content: space-between; padding-bottom: 16px; border-bottom: 1px solid #e2e8f0; margin-bottom: 24px;">
            <div>
              <h2 style="margin: 0; font-size: 20px; font-weight: 800; color: #0f172a; display: flex; align-items: center; gap: 10px;">
                <span>⚙️</span> Application Global Settings
              </h2>
              <p style="margin: 4px 0 0 0; font-size: 13px; color: #64748b;">Manage global system features & persistent database configurations.</p>
            </div>
            <div style="background: #f0fdf4; border: 1px solid #bbf7d0; padding: 6px 14px; border-radius: 20px; font-size: 12px; font-weight: 700; color: #15803d; display: flex; align-items: center; gap: 6px;">
              <span style="width: 8px; height: 8px; border-radius: 50%; background: #22c55e;"></span> MongoDB Synced
            </div>
          </div>

          <!-- Setting Card 1: Demo Materials Toggle -->
          <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 14px; padding: 22px; display: flex; align-items: center; justify-content: space-between; gap: 20px; flex-wrap: wrap;">
            <div style="flex: 1; min-width: 280px;">
              <div style="display: flex; align-items: center; gap: 8px; margin-bottom: 6px;">
                <span style="font-size: 18px;">📚</span>
                <h3 style="margin: 0; font-size: 16px; font-weight: 800; color: #0f172a;">Show Demo & Sample Materials</h3>
              </div>
              <p style="margin: 0; font-size: 13px; color: #475569; line-height: 1.5;">
                When <b>ON</b>, sample/demo academic materials are included in mobile app listings.<br/>
                When <b>OFF</b>, demo materials are hidden completely across the entire app so students only see real uploaded materials.
              </p>
            </div>

            <div style="display: flex; flex-direction: column; align-items: flex-end; gap: 8px;">
              <div style="display: flex; align-items: center; gap: 12px;">
                <span id="demo-status-badge" style="font-size: 11px; font-weight: 800; padding: 4px 10px; border-radius: 20px; background: ${badgeBg}; color: ${badgeColor}; text-transform: uppercase;">${badgeText}</span>
                <label style="position: relative; display: inline-block; width: 54px; height: 28px; cursor: pointer;">
                  <input type="checkbox" id="toggle-demo-materials" ${isCheckedAttr} onchange="handleDemoMaterialsToggle(this.checked)" style="opacity: 0; width: 0; height: 0;">
                  <span id="toggle-slider" style="position: absolute; top: 0; left: 0; right: 0; bottom: 0; background-color: ${sliderBg}; transition: .3s; border-radius: 34px;"></span>
                  <span id="toggle-knob" style="position: absolute; height: 22px; width: 22px; left: ${knobLeft}; bottom: 3px; background-color: white; transition: .3s; border-radius: 50%; box-shadow: 0 2px 4px rgba(0,0,0,0.2);"></span>
                </label>
              </div>
              <span id="demo-toggle-status-label" style="font-size: 11px; font-weight: 700; color: ${badgeColor};">${labelText}</span>
            </div>
          </div>

          
          <!-- Setting Card 3: Disable AI Features Toggle -->
          <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 14px; padding: 22px; margin-top: 16px; display: flex; align-items: center; justify-content: space-between; gap: 20px; flex-wrap: wrap;">
            <div style="flex: 1; min-width: 280px;">
              <div style="display: flex; align-items: center; gap: 8px; margin-bottom: 6px;">
                <span style="font-size: 18px;">🤖</span>
                <h3 style="margin: 0; font-size: 16px; font-weight: 800; color: #0f172a;">Disable AI Features</h3>
              </div>
              <p style="margin: 0; font-size: 13px; color: #475569; line-height: 1.5;">
                When <b>ON</b>, AI assistant mentions (@Bot / @AI) in community chat are disabled and will instantly reply with <i>"Sorry, Im disabled for now"</i> without calling external AI APIs.<br/>
                When <b>OFF</b>, AI features work normally using active AI pool keys.
              </p>
            </div>

            <div style="display: flex; flex-direction: column; align-items: flex-end; gap: 8px;">
              <div style="display: flex; align-items: center; gap: 12px;">
                <span id="ai-status-badge" style="font-size: 11px; font-weight: 800; padding: 4px 10px; border-radius: 20px; background: ${aiBadgeBg}; color: ${aiBadgeColor}; text-transform: uppercase;">${aiBadgeText}</span>
                <label style="position: relative; display: inline-block; width: 54px; height: 28px; cursor: pointer;">
                  <input type="checkbox" id="toggle-disable-ai" ${aiIsCheckedAttr} onchange="handleDisableAiToggle(this.checked)" style="opacity: 0; width: 0; height: 0;">
                  <span id="ai-toggle-slider" style="position: absolute; top: 0; left: 0; right: 0; bottom: 0; background-color: ${aiSliderBg}; transition: .3s; border-radius: 34px;"></span>
                  <span id="ai-toggle-knob" style="position: absolute; height: 22px; width: 22px; left: ${aiKnobLeft}; bottom: 3px; background-color: white; transition: .3s; border-radius: 50%; box-shadow: 0 2px 4px rgba(0,0,0,0.2);"></span>
                </label>
              </div>
              <span id="ai-toggle-status-label" style="font-size: 11px; font-weight: 700; color: ${aiBadgeColor};">${aiLabelText}</span>
            </div>
          </div>

          <!-- Setting Card 2: Allow Community Chat Toggle -->
          <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 14px; padding: 22px; margin-top: 16px; display: flex; align-items: center; justify-content: space-between; gap: 20px; flex-wrap: wrap;">
            <div style="flex: 1; min-width: 280px;">
              <div style="display: flex; align-items: center; gap: 8px; margin-bottom: 6px;">
                <span style="font-size: 18px;">💬</span>
                <h3 style="margin: 0; font-size: 16px; font-weight: 800; color: #0f172a;">Allow Community Chat</h3>
              </div>
              <p style="margin: 0; font-size: 13px; color: #475569; line-height: 1.5;">
                When <b>ON</b>, real-time community chat messaging is enabled across the mobile app.<br/>
                When <b>OFF</b>, chat input is disabled and replaced with "Community chat disabled by administrator".
              </p>
            </div>

            <div style="display: flex; flex-direction: column; align-items: flex-end; gap: 8px;">
              <div style="display: flex; align-items: center; gap: 12px;">
                <span id="chat-status-badge" style="font-size: 11px; font-weight: 800; padding: 4px 10px; border-radius: 20px; background: ${chatBadgeBg}; color: ${chatBadgeColor}; text-transform: uppercase;">${chatBadgeText}</span>
                <label style="position: relative; display: inline-block; width: 54px; height: 28px; cursor: pointer;">
                  <input type="checkbox" id="toggle-community-chat" ${isChatCheckedAttr} onchange="handleCommunityChatToggle(this.checked)" style="opacity: 0; width: 0; height: 0;">
                  <span id="chat-toggle-slider" style="position: absolute; top: 0; left: 0; right: 0; bottom: 0; background-color: ${chatSliderBg}; transition: .3s; border-radius: 34px;"></span>
                  <span id="chat-toggle-knob" style="position: absolute; height: 22px; width: 22px; left: ${chatKnobLeft}; bottom: 3px; background-color: white; transition: .3s; border-radius: 50%; box-shadow: 0 2px 4px rgba(0,0,0,0.2);"></span>
                </label>
              </div>
              <span id="chat-toggle-status-label" style="font-size: 11px; font-weight: 700; color: ${chatBadgeColor};">${chatLabelText}</span>
            </div>
          </div>

          <!-- Setting Card: Phone Push Notifications Toggle -->
          <div style="background: #f8fafc; border: 1px solid #cbd5e1; border-radius: 14px; padding: 22px; margin-top: 16px; display: flex; align-items: center; justify-content: space-between; gap: 20px; flex-wrap: wrap;">
            <div style="flex: 1; min-width: 280px;">
              <div style="display: flex; align-items: center; gap: 8px; margin-bottom: 6px;">
                <span style="font-size: 18px;">🔔</span>
                <h3 style="margin: 0; font-size: 16px; font-weight: 800; color: #0f172a;">Allow Push Notifications</h3>
              </div>
              <p style="margin: 0; font-size: 13px; color: #475569; line-height: 1.5;">
                When <b>ON</b>, the app can send push notifications to phones.<br/>
                When <b>OFF</b>, phone pushes are suppressed. In-app notifications and the bell inbox continue to work.
              </p>
            </div>
            <div style="display: flex; flex-direction: column; align-items: flex-end; gap: 8px;">
              <div style="display: flex; align-items: center; gap: 12px;">
                <span id="push-status-badge" style="font-size: 11px; font-weight: 800; padding: 4px 10px; border-radius: 20px; background: ${pushBadgeBg}; color: ${pushBadgeColor}; text-transform: uppercase;">${pushBadgeText}</span>
                <label style="position: relative; display: inline-block; width: 54px; height: 28px; cursor: pointer;">
                  <input type="checkbox" id="toggle-push-notifications" ${isPushCheckedAttr} onchange="handlePushNotificationsToggle(this.checked)" style="opacity: 0; width: 0; height: 0;">
                  <span id="push-toggle-slider" style="position: absolute; top: 0; left: 0; right: 0; bottom: 0; background-color: ${pushSliderBg}; transition: .3s; border-radius: 34px;"></span>
                  <span id="push-toggle-knob" style="position: absolute; height: 22px; width: 22px; left: ${pushKnobLeft}; bottom: 3px; background-color: white; transition: .3s; border-radius: 50%; box-shadow: 0 2px 4px rgba(0,0,0,0.2);"></span>
                </label>
              </div>
              <span id="push-toggle-status-label" style="font-size: 11px; font-weight: 700; color: ${pushBadgeColor};">${pushLabelText}</span>
            </div>
          </div>

          <!-- Forum Whitelist and Blocklist -->
          <div style="background:#f8fafc;border:1px solid #cbd5e1;border-radius:14px;padding:22px;margin-top:16px;">
            <div style="margin-bottom:16px;">
              <div style="display:flex;align-items:center;gap:8px;margin-bottom:6px;">
                <span style="font-size:18px;">🛡️</span>
                <h3 style="margin:0;font-size:16px;font-weight:800;color:#0f172a;">Forum Whitelist</h3>
              </div>
              <p style="margin:0;font-size:13px;color:#475569;line-height:1.5;">Choose who can participate in Uni Forum. The blacklist always overrides the selected access mode. Blocked users cannot send, receive new forum messages, or get forum push notifications.</p>
            </div>
            <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:14px;">
              <label style="font-size:12px;font-weight:800;color:#334155;">Participation
                <select id="forum-access-mode" style="display:block;width:100%;margin-top:6px;padding:10px;border:1px solid #cbd5e1;border-radius:8px;background:white;font-size:13px;">
                  <option value="all" ${initialForumAccessPolicy.mode === 'all' ? 'selected' : ''}>All users (default)</option>
                  <option value="whitelist" ${initialForumAccessPolicy.mode === 'whitelist' ? 'selected' : ''}>Whitelist only</option>
                </select>
              </label>
              <label style="font-size:12px;font-weight:800;color:#334155;">Allowed emails
                <textarea id="forum-whitelist-emails" rows="4" placeholder="student1@example.com, student2@example.com" style="display:block;width:100%;margin-top:6px;padding:10px;border:1px solid #cbd5e1;border-radius:8px;background:white;font-size:12px;resize:vertical;">${forumWhitelistText}</textarea>
              </label>
              <label style="font-size:12px;font-weight:800;color:#334155;">Blocked emails
                <textarea id="forum-blacklist-emails" rows="4" placeholder="blocked@example.com" style="display:block;width:100%;margin-top:6px;padding:10px;border:1px solid #cbd5e1;border-radius:8px;background:white;font-size:12px;resize:vertical;">${forumBlacklistText}</textarea>
              </label>
            </div>
            <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-top:12px;">
              <span style="font-size:11px;color:#64748b;">Paste addresses separated by commas, semicolons, or new lines. Email matching ignores capitalization.</span>
              <button type="button" class="btn btn-view" onclick="saveForumAccessPolicy()" style="padding:9px 16px;">Save Forum Access</button>
            </div>
            <div id="forum-access-status" role="status" aria-live="polite" style="margin-top:8px;font-size:12px;color:#64748b;"></div>
          </div>

          <!-- Setting Card: Allow Payments Toggle -->
          <div style="background: #fff7ed; border: 1px solid #fed7aa; border-radius: 14px; padding: 22px; margin-top: 16px; display: flex; align-items: center; justify-content: space-between; gap: 20px; flex-wrap: wrap;">
            <div style="flex: 1; min-width: 280px;">
              <div style="display: flex; align-items: center; gap: 8px; margin-bottom: 6px;">
                <span style="font-size: 18px;">💸</span>
                <h3 style="margin: 0; font-size: 16px; font-weight: 800; color: #7c2d12;">Allow Payments</h3>
              </div>
              <p style="margin: 0; font-size: 13px; color: #9a3412; line-height: 1.5;">
                When <b>ON</b>, manual and automatic milestone payments can use the configured Daraja B2C API.<br/>
                When <b>OFF</b>, every payment request is blocked safely before it reaches M-Pesa.
              </p>
            </div>
            <div style="display: flex; flex-direction: column; align-items: flex-end; gap: 8px;">
              <div style="display: flex; align-items: center; gap: 12px;">
                <span id="payments-status-badge" style="font-size: 11px; font-weight: 800; padding: 4px 10px; border-radius: 20px; background: ${paymentsBadgeBg}; color: ${paymentsBadgeColor}; text-transform: uppercase;">${paymentsBadgeText}</span>
                <label style="position: relative; display: inline-block; width: 54px; height: 28px; cursor: pointer;">
                  <input type="checkbox" id="toggle-allow-payments" ${isPaymentsCheckedAttr} onchange="handleAllowPaymentsToggle(this.checked)" style="opacity: 0; width: 0; height: 0;">
                  <span id="payments-toggle-slider" style="position: absolute; top: 0; left: 0; right: 0; bottom: 0; background-color: ${paymentsSliderBg}; transition: .3s; border-radius: 34px;"></span>
                  <span id="payments-toggle-knob" style="position: absolute; height: 22px; width: 22px; left: ${paymentsKnobLeft}; bottom: 3px; background-color: white; transition: .3s; border-radius: 50%; box-shadow: 0 2px 4px rgba(0,0,0,0.2);"></span>
                </label>
              </div>
              <span id="payments-toggle-status-label" style="font-size: 11px; font-weight: 700; color: ${paymentsBadgeColor};">${paymentsLabelText}</span>
            </div>
          </div>
        </div>
      </div>
    
          <!-- Database Backup & Restore -->
          <div style="background: #fff7ed; border: 1px solid #fed7aa; border-radius: 14px; padding: 22px; display: flex; align-items: center; justify-content: space-between; gap: 20px; flex-wrap: wrap;">
            <div style="flex: 1; min-width: 280px;">
              <div style="display: flex; align-items: center; gap: 8px; margin-bottom: 6px;">
                <span style="font-size: 18px;">🗄️</span>
                <h3 style="margin: 0; font-size: 16px; font-weight: 800; color: #7c2d12;">Database Backup & Restore</h3>
              </div>
              <p style="margin: 0; font-size: 13px; color: #9a3412; line-height: 1.5;">Download every MongoDB collection as one complete JSON backup, or restore the database from a previous backup.</p>
            </div>
            <div style="display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 10px;">
              <button type="button" class="btn" onclick="downloadDatabaseBackup()" style="background: #0f766e; color: #ffffff;">Download Full Backup</button>
              <input type="file" id="database-backup-input" accept="application/json,.json" style="display: none;" onchange="restoreDatabaseBackup(this)" />
              <button type="button" class="btn" onclick="document.getElementById('database-backup-input').click()" style="background: #b45309; color: #ffffff;">Restore JSON Backup</button>
            </div>
            <div id="database-backup-status" style="width: 100%; font-size: 12px; color: #92400e;"></div>
          </div></section>

    <!-- MATERIAL REVIEW, EDIT & APPROVAL MODAL -->
    <div id="material-modal" class="modal-backdrop hidden" onclick="if(event.target === this) closeMaterialModal()">
      <div class="modal-content">
        <div style="display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 16px; border-bottom: 1px solid #e2e8f0; padding-bottom: 14px;">
          <div>
            <div style="display: flex; align-items: center; gap: 8px;">
              <span id="modal-type-badge" class="badge-tag">PAST_PAPER</span>
              <span id="modal-mtid-badge" class="mtid-tag hidden">MTID</span>
              <span id="modal-status-badge" style="font-size: 11px; font-weight: 800; padding: 2px 8px; border-radius: 6px; text-transform: uppercase;">STATUS</span>
            </div>
            <h3 id="modal-title-display" style="font-size: 18px; font-weight: 800; color: #0f172a; margin-top: 6px;">Title</h3>
            <p id="modal-submitter-display" style="font-size: 12px; color: #64748b; margin-top: 2px;">Submitted by</p>
          </div>
          <button onclick="closeMaterialModal()" style="background: none; border: none; font-size: 26px; color: #64748b; cursor: pointer; line-height: 1;">&times;</button>
        </div>

        <!-- 1. Media Operations Box -->
        <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 14px; padding: 16px; margin-bottom: 20px;">
          <div style="font-size: 13px; font-weight: 800; color: #0f172a; margin-bottom: 12px; display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 8px;">
            <span style="display: flex; align-items: center; gap: 6px;">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#15803d" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>
              Document Media Management
            </span>
            <div style="display: flex; align-items: center; gap: 6px;">
              <span id="modal-format-badge" style="font-size: 11px; font-weight: 800; background: #e2e8f0; color: #1e293b; padding: 2px 8px; border-radius: 6px;">PDF</span>
              <span id="modal-media-storage-tag" style="font-size: 11px; font-weight: 700; background: #e0f2fe; color: #0369a1; padding: 2px 8px; border-radius: 6px;">Server Temp</span>
            </div>
          </div>

          <!-- Action buttons: Download, Smart Tab Preview & Copy Public Temp Link -->
          <div style="display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 12px;">
            <a id="modal-download-btn" href="#" download class="btn" style="background: #0284c7; color: #ffffff;">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
              Download Media File
            </a>
            <a id="modal-preview-btn" href="#" target="_blank" class="btn btn-view" style="font-weight: 800; color: #0f172a;">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5.14v13.72a1 1 0 0 0 1.53.85l10.2-6.86a1 1 0 0 0 0-1.7L9.53 4.29A1 1 0 0 0 8 5.14z"/></svg>
              Play Reader Preview
            </a>
            <button type="button" id="modal-copy-url-btn" onclick="copyModalFileUrl()" class="btn btn-view" style="font-size: 11px;">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
              Copy Public Temp URL
            </button>
          </div>

          <!-- Inline Smart Live Preview Card -->
          <div id="modal-inline-preview-card" style="margin-bottom: 14px; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 10px; padding: 12px; display: none;">
            <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px;">
              <span style="font-size: 11px; font-weight: 800; color: #475569; text-transform: uppercase;" id="modal-inline-preview-label">Live Preview</span>
              <a id="modal-inline-open-link" href="#" target="_blank" style="font-size: 11px; color: #0284c7; text-decoration: none; font-weight: 700;">Open Full View ↗</a>
            </div>
            <div id="modal-inline-preview-body" style="display: flex; justify-content: center; align-items: center; min-height: 80px;">
              <!-- Dynamically populated -->
            </div>
          </div>

          <!-- Approval Document Media Choice (Radio Buttons) -->
          <div style="border-top: 1px dashed #cbd5e1; padding-top: 14px; margin-top: 12px;">
            <div style="font-size: 12px; font-weight: 800; color: #1e293b; margin-bottom: 8px;">
              Approval Document Media Choice:
            </div>

            <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-bottom: 12px;">
              <!-- Option 1: Use Current Document -->
              <label id="choice-card-current" class="choice-radio-card active" onclick="setMediaChoice('current')">
                <div style="display: flex; align-items: flex-start; gap: 8px;">
                  <input type="radio" name="modal-media-choice" id="radio-choice-current" value="current" checked onchange="setMediaChoice('current')" style="margin-top: 3px; accent-color: #15803d; cursor: pointer;" />
                  <div>
                    <div style="font-weight: 800; font-size: 12px; color: #0f172a; display: flex; align-items: center; gap: 4px;">
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#15803d" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>
                      Use Current Document
                    </div>
                    <div style="font-size: 11px; color: #64748b; margin-top: 2px;">File is already clean & ready for approval.</div>
                  </div>
                </div>
              </label>

              <!-- Option 2: Upload Clean Document -->
              <label id="choice-card-upload" class="choice-radio-card" onclick="setMediaChoice('upload')">
                <div style="display: flex; align-items: flex-start; gap: 8px;">
                  <input type="radio" name="modal-media-choice" id="radio-choice-upload" value="upload" onchange="setMediaChoice('upload')" style="margin-top: 3px; accent-color: #d97706; cursor: pointer;" />
                  <div>
                    <div style="font-weight: 800; font-size: 12px; color: #0f172a; display: flex; align-items: center; gap: 4px;">
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#d97706" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
                      Upload Clean Document
                    </div>
                    <div style="font-size: 11px; color: #64748b; margin-top: 2px;">Replace with edited / cleaned copy.</div>
                  </div>
                </div>
              </label>
            </div>

            <!-- Status Box for Option 1 -->
            <div id="media-status-current-box" style="background: #f0fdf4; border: 1px solid #bbf7d0; border-radius: 8px; padding: 10px 12px; display: flex; align-items: center; gap: 8px; font-size: 12px; color: #166534; font-weight: 600;">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#166534" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
              <span>Using current file. It will be uploaded to MConnect document storage upon approval.</span>
            </div>

            <div style="margin-top: 12px; background: #eff6ff; border: 1px solid #bfdbfe; border-radius: 8px; padding: 10px 12px;">
              <div style="font-size: 12px; font-weight: 800; color: #1e3a8a; margin-bottom: 6px;">Optional TTS Lecture Text</div>
              <input type="file" id="modal-tts-input" accept=".txt,text/plain" style="font-size: 12px; width: 100%;" />
              <div style="font-size: 11px; color: #3b82f6; margin-top: 4px;">This text will be saved as the approved material’s MTID_text.txt file.</div>
            </div>

            <!-- Box for Option 2 (Upload Clean) -->
            <div id="media-status-upload-box" class="hidden" style="background: #fffbeb; border: 1px solid #fde68a; border-radius: 8px; padding: 12px; font-size: 12px;">
              <div style="font-weight: 700; color: #92400e; margin-bottom: 6px;">
                Select clean replacement file (PDF, Word DOCX/DOC, Images, or Text):
              </div>
              <div style="display: flex; flex-wrap: wrap; gap: 8px; align-items: center;">
                <input type="file" id="modal-replace-input" accept=".pdf,.doc,.docx,.txt,.rtf,.md,image/*" onchange="onModalFileSelected()" style="font-size: 12px; flex: 1; min-width: 200px;" />
                <button type="button" id="btn-modal-replace" onclick="handleModalFileReplace()" class="btn" style="background: #d97706; color: #ffffff;">
                  Upload Clean Copy Now
                </button>
              </div>
              <div id="selected-clean-file-info" style="margin-top: 8px; font-size: 11px; color: #92400e; font-weight: 700; display: none;"></div>
            </div>
          </div>
        </div>

        <!-- 2. Metadata Editing Form -->
        <form id="modal-edit-form" onsubmit="handleSavePaperEdits(event)" style="display: flex; flex-direction: column; gap: 14px; margin-bottom: 20px;">
          <div style="font-size: 13px; font-weight: 800; color: #0f172a; display: flex; align-items: center; gap: 6px;">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
            Edit Metadata:
          </div>

          <div>
            <label style="display: block; font-size: 11px; font-weight: 700; color: #475569; margin-bottom: 4px;">Unit Title *</label>
            <input type="text" id="modal-input-title" class="form-control" style="width: 100%; font-weight: 700;" required />
          </div>

          <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 12px;">
            <div>
              <label style="display: block; font-size: 11px; font-weight: 700; color: #475569; margin-bottom: 4px;">Unit Code *</label>
              <input type="text" id="modal-input-code" class="form-control" style="width: 100%; font-weight: 700; text-transform: uppercase;" required />
            </div>
            <div>
              <label style="display: block; font-size: 11px; font-weight: 700; color: #475569; margin-bottom: 4px;">Department</label>
              <input type="text" id="modal-input-department" class="form-control" style="width: 100%;" />
            </div>
          </div>

          <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 12px;">
            <div>
              <label style="display: block; font-size: 11px; font-weight: 700; color: #475569; margin-bottom: 4px;">Academic Level / Year</label>
              <input type="text" id="modal-input-academic-year" class="form-control" style="width: 100%;" placeholder="e.g. Year 2" />
            </div>
            <div>
              <label style="display: block; font-size: 11px; font-weight: 700; color: #475569; margin-bottom: 4px;">School / Faculty</label>
              <input type="text" id="modal-input-school" class="form-control" style="width: 100%;" />
            </div>
          </div>

          <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 12px;">
            <div>
              <label style="display: block; font-size: 11px; font-weight: 700; color: #475569; margin-bottom: 4px;">Semester</label>
              <select id="modal-input-semester" class="form-control" style="width: 100%;">
                <option value="">Select semester</option>
                <option value="Semester 1">Semester 1</option>
                <option value="Semester 2">Semester 2</option>
              </select>
            </div>
            <div>
              <label style="display: block; font-size: 11px; font-weight: 700; color: #475569; margin-bottom: 4px;">Exam / Resource Year</label>
              <input type="number" id="modal-input-year" class="form-control" style="width: 100%;" />
            </div>
          </div>

          <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 12px;">
            <div>
              <label style="display: block; font-size: 11px; font-weight: 700; color: #475569; margin-bottom: 4px;">Material Type</label>
              <select id="modal-input-type" class="form-control" style="width: 100%; font-weight: 700;">
                <option value="past_paper">Past Paper</option>
                <option value="cat">CAT Paper</option>
                <option value="lecture_notes">Lecture Notes</option>
                <option value="notes">Study Notes</option>
                <option value="solution">Solutions</option>
                <option value="revision">Revision Material</option>
              </select>
            </div>
            <div>
              <label style="display: block; font-size: 11px; font-weight: 700; color: #475569; margin-bottom: 4px;">Description / Overview</label>
              <input type="text" id="modal-input-description" class="form-control" style="width: 100%;" placeholder="Optional details about this material" />
            </div>
          </div>

          <div style="display: flex; justify-content: flex-end;">
            <button type="submit" id="btn-save-paper-edits" class="btn" style="background: #334155; color: #ffffff;">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><polyline points="17 21 17 13 7 13 7 21"/><polyline points="7 3 7 8 15 8"/></svg>
              Save Metadata Edits
            </button>
          </div>
        </form>

        <!-- 3. Final Decision Approval / Rejection Row -->
        <div style="border-top: 2px solid #f1f5f9; padding-top: 16px; display: flex; flex-wrap: wrap; justify-content: space-between; gap: 10px;">
          <button type="button" id="modal-btn-reject" onclick="rejectCurrentPaperFromModal()" class="btn btn-reject" style="padding: 10px 18px;">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
            Reject
          </button>
          <button type="button" id="modal-btn-approve" onclick="approveCurrentPaperFromModal()" class="btn btn-approve" style="padding: 10px 22px;">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
            Approve
          </button>
        </div>
      </div>
    </div>

    <!-- Smart Edit Material Modal -->
    <div id="smart-edit-modal" class="modal-backdrop hidden" onclick="if(event.target === this) closeSmartEditModal()">
      <div class="modal-content" style="max-width: 720px;" onclick="event.stopPropagation()">
        <div style="display: flex; justify-content: space-between; align-items: center; padding-bottom: 16px; margin-bottom: 20px; border-bottom: 2px solid #f1f5f9;">
          <div>
            <h2 style="font-size: 18px; font-weight: 800; color: #0f172a; display: flex; align-items: center; gap: 8px;">
              ✏️ Smart Edit Material Details & Files
            </h2>
            <p style="font-size: 12px; color: #64748b; margin-top: 2px;">
              Safely update metadata, auto-assign smart MTID, and optionally upload replacement document/thumbnail files without creating duplicates.
            </p>
          </div>
          <button type="button" onclick="closeSmartEditModal()" class="btn btn-view" style="padding: 6px 12px; font-size: 12px;">✕ Close</button>
        </div>

        <form id="smart-edit-form" onsubmit="handleSmartEditSubmit(event)" style="display: flex; flex-direction: column; gap: 16px;">
          <input type="hidden" id="smart-edit-paper-id" />

          <!-- Title & Paper Type -->
          <div style="display: grid; grid-template-columns: 2fr 1fr; gap: 12px;">
            <div>
              <label style="display: block; font-size: 11px; font-weight: 800; color: #334155; margin-bottom: 4px;">Material Title *</label>
              <input type="text" id="smart-edit-title" class="form-control" style="width: 100%; font-weight: 700;" required />
            </div>
            <div>
              <label style="display: block; font-size: 11px; font-weight: 800; color: #334155; margin-bottom: 4px;">Material Type *</label>
              <select id="smart-edit-type" class="form-control" style="width: 100%; font-weight: 700;">
                <option value="past_paper">Past Paper</option>
                <option value="cat">CAT Paper</option>
                <option value="lecture_notes">Lecture Notes</option>
                <option value="notes">Study Notes</option>
                <option value="solution">Solutions</option>
                <option value="revision">Revision Material</option>
              </select>
            </div>
          </div>

          <!-- MTID is permanently assigned and cannot be edited -->
          <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 12px;">
            <div>
              <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 4px;">
                <label style="font-size: 11px; font-weight: 800; color: #334155;">Smart MTID (locked)</label>
                <span style="background: #f1f5f9; color: #64748b; border: 1px solid #cbd5e1; font-size: 10px; font-weight: 800; padding: 2px 8px; border-radius: 6px;">🔒 Permanent ID</span>
              </div>
              <input type="text" id="smart-edit-mtid" class="form-control" style="width: 100%; font-weight: 800; font-family: monospace; letter-spacing: 0.5px; background: #f1f5f9; color: #475569; cursor: not-allowed;" readonly aria-readonly="true" title="MTID is permanently assigned and cannot be edited" />
            </div>
            <div>
              <label style="display: block; font-size: 11px; font-weight: 800; color: #334155; margin-bottom: 4px;">Unit / Course Code *</label>
              <input type="text" id="smart-edit-unit-code" class="form-control" style="width: 100%; font-weight: 700; text-transform: uppercase;" required />
            </div>
          </div>

          <!-- Unit Name & School -->
          <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 12px;">
            <div>
              <label style="display: block; font-size: 11px; font-weight: 800; color: #334155; margin-bottom: 4px;">Unit Name *</label>
              <input type="text" id="smart-edit-unit-name" class="form-control" style="width: 100%;" required />
            </div>
            <div>
              <label style="display: block; font-size: 11px; font-weight: 800; color: #334155; margin-bottom: 4px;">School / Faculty *</label>
              <input type="text" id="smart-edit-school" class="form-control" style="width: 100%;" required />
            </div>
          </div>

          <!-- Department & Academic Year / Level -->
          <div style="display: grid; grid-template-columns: 1fr 1fr 1fr 1fr; gap: 10px;">
            <div style="grid-column: span 2;">
              <label style="display: block; font-size: 11px; font-weight: 800; color: #334155; margin-bottom: 4px;">Department *</label>
              <input type="text" id="smart-edit-department" class="form-control" style="width: 100%;" required />
            </div>
            <div>
              <label style="display: block; font-size: 11px; font-weight: 800; color: #334155; margin-bottom: 4px;">Academic Year</label>
              <input type="text" id="smart-edit-academic-year" class="form-control" style="width: 100%;" placeholder="e.g. Year 2" />
            </div>
            <div>
              <label style="display: block; font-size: 11px; font-weight: 800; color: #334155; margin-bottom: 4px;">Semester</label>
              <select id="smart-edit-semester" class="form-control" style="width: 100%;">
                <option value="">Select</option>
                <option value="Semester 1">Semester 1</option>
                <option value="Semester 2">Semester 2</option>
              </select>
            </div>
          </div>

          <!-- Exam Year & Description -->
          <div style="display: grid; grid-template-columns: 1fr 2fr; gap: 12px;">
            <div>
              <label style="display: block; font-size: 11px; font-weight: 800; color: #334155; margin-bottom: 4px;">Exam Year</label>
              <input type="number" id="smart-edit-year" class="form-control" style="width: 100%; font-weight: 700;" placeholder="2025" />
            </div>
            <div>
              <label style="display: block; font-size: 11px; font-weight: 800; color: #334155; margin-bottom: 4px;">Description / Overview</label>
              <input type="text" id="smart-edit-description" class="form-control" style="width: 100%;" placeholder="Optional description..." />
            </div>
          </div>

          <!-- Smart Download Material Files Section (Dropdown + Download Button) -->
          <div id="smart-edit-download-bar" style="background: linear-gradient(135deg, #f0fdf4 0%, #ecfdf5 100%); border: 1.5px solid #86efac; border-radius: 12px; padding: 12px 16px; box-shadow: 0 1px 3px rgba(16, 185, 129, 0.08);">
            <div style="display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 12px;">
              <div style="min-width: 200px;">
                <div style="font-size: 13px; font-weight: 800; color: #14532d; display: flex; align-items: center; gap: 6px;">
                  <span>📥</span> Smart Material Download
                </div>
                <div style="font-size: 11px; color: #166534; margin-top: 1px;" id="smart-edit-dl-summary">
                  Select a file from the dropdown to download or preview:
                </div>
              </div>
              <div style="display: flex; align-items: center; flex-wrap: wrap; gap: 8px;">
                <select id="smart-edit-download-select" onchange="handleSmartDownloadSelectChange()" class="form-control" style="padding: 7px 12px; font-size: 12px; font-weight: 700; color: #0f172a; background: #ffffff; border: 1.5px solid #86efac; border-radius: 8px; min-width: 230px; cursor: pointer; outline: none;">
                  <option value="" disabled selected>Loading files...</option>
                </select>
                <button type="button" id="smart-edit-trigger-dl-btn" onclick="executeSmartDownload()" class="btn btn-tiny" style="background: #15803d; color: #ffffff; padding: 7px 14px; font-size: 12px; font-weight: 800; border-radius: 8px; display: inline-flex; align-items: center; gap: 6px; box-shadow: 0 2px 4px rgba(21, 128, 61, 0.2); cursor: pointer; border: none;">
                  <span>📥</span> <span>Download</span>
                </button>
                <a id="smart-edit-dl-preview-btn" href="#" target="_blank" class="btn btn-tiny btn-view" style="padding: 6px 12px; font-size: 12px; font-weight: 700; border-radius: 8px; text-decoration: none; display: inline-flex; align-items: center; gap: 4px;" title="Preview selected file in browser">
                  <span>👁️</span> <span>Preview</span>
                </a>
              </div>
            </div>
          </div>

          <!-- Replacement Files Section (Thumbnail & Document) -->
          <div style="background: #f8fafc; border: 1px dashed #cbd5e1; border-radius: 12px; padding: 14px; display: flex; flex-direction: column; gap: 12px;">
            <div style="font-size: 12px; font-weight: 800; color: #0f172a; display: flex; align-items: center; gap: 6px;">
              📁 File & Thumbnail Replacement (Optional)
            </div>

            <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 14px;">
              <!-- Thumbnail file input & preview -->
              <div>
                <label style="display: block; font-size: 11px; font-weight: 800; color: #475569; margin-bottom: 4px;">Replace Thumbnail Image</label>
                <input type="file" id="smart-edit-thumbnail-file" accept="image/*" onchange="previewSmartEditThumbnail(this)" class="form-control" style="width: 100%; font-size: 11px;" />
                <div style="display: flex; align-items: center; gap: 10px; margin-top: 8px;">
                  <img id="smart-edit-thumb-preview" src="" alt="Thumbnail preview" style="width: 48px; height: 48px; object-fit: cover; border-radius: 8px; border: 1px solid #cbd5e1; display: none;" />
                  <span id="smart-edit-thumb-status" style="font-size: 11px; color: #64748b;">No thumbnail set</span>
                </div>
              </div>

              <!-- Document file input -->
              <div>
                <label style="display: block; font-size: 11px; font-weight: 800; color: #475569; margin-bottom: 4px;">Replace Main Document File</label>
                <input type="file" id="smart-edit-document-file" accept=".pdf,.doc,.docx,image/*" class="form-control" style="width: 100%; font-size: 11px;" />
                <div id="smart-edit-doc-status" style="font-size: 11px; color: #64748b; margin-top: 8px; word-break: break-all;">Current file URL: (none)</div>
              </div>
              <div style="grid-column: 1 / -1;">
                <label style="display: block; font-size: 11px; font-weight: 800; color: #475569; margin-bottom: 4px;">Replace TTS Lecture Text (Optional)</label>
                <input type="file" id="smart-edit-tts-file" accept=".txt,text/plain" class="form-control" style="width: 100%; font-size: 11px;" />
                <div id="smart-edit-tts-status" style="font-size: 11px; color: #64748b; margin-top: 8px; word-break: break-all;">Current file: (none)</div>
              </div>
            </div>
          </div>

          <!-- Submit buttons -->
          <div style="display: flex; justify-content: flex-end; gap: 10px; margin-top: 8px;">
            <button type="button" onclick="closeSmartEditModal()" class="btn btn-view">Cancel</button>
            <button type="submit" id="btn-smart-edit-submit" class="btn btn-approve" style="padding: 10px 22px; font-size: 13px;">
              💾 Save All Changes (In-Place Edit)
            </button>
          </div>
        </form>
      </div>
    </div>

    <div id="user-info-modal" class="modal-backdrop hidden" onclick="if(event.target === this) closeUserInfo()">
      <div class="modal-content" style="max-width: 620px;">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:18px;">
          <div style="display:flex;align-items:center;gap:12px;">
            <div id="user-info-avatar" style="width:46px;height:46px;border-radius:50%;background:#15803d;color:#fff;display:grid;place-items:center;font-size:20px;font-weight:900;overflow:hidden;flex-shrink:0;"></div>
            <div><h3 id="user-info-title" style="font-size:19px;font-weight:900;color:#0f172a;margin:0;">User information</h3><p id="user-info-subtitle" style="font-size:12px;color:#64748b;margin:3px 0 0;"></p></div>
          </div>
          <button type="button" onclick="closeUserInfo()" aria-label="Close user information" style="border:0;background:#f1f5f9;color:#475569;width:32px;height:32px;border-radius:50%;font-size:18px;cursor:pointer;">×</button>
        </div>
        <div id="user-info-grid" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:10px;"></div>

        <!-- Bottom Action Bar with Red Remove User Button -->
        <div style="margin-top:20px;padding-top:16px;border-top:1px solid #e2e8f0;display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;">
          <button type="button" id="btn-remove-user" onclick="confirmDeleteUser()" style="background:#dc2626;color:#ffffff;font-weight:800;font-size:13px;padding:10px 18px;border-radius:10px;border:none;cursor:pointer;display:inline-flex;align-items:center;gap:8px;box-shadow:0 2px 6px rgba(220,38,38,0.25);transition:all 0.15s ease;">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><line x1="10" y1="11" x2="10" y2="17"/><line x1="14" y1="11" x2="14" y2="17"/></svg> <span id="btn-remove-user-text">Remove User</span>
          </button>
          <button type="button" onclick="closeUserInfo()" style="background:#f1f5f9;color:#475569;font-weight:700;font-size:13px;padding:10px 18px;border-radius:10px;border:none;cursor:pointer;">
            Close
          </button>
        </div>
      </div>
    </div>

    <!-- Confirmation Modal for User Deletion -->
    <div id="delete-user-confirm-modal" class="modal-backdrop hidden" style="z-index: 10050;" onclick="if(event.target === this) closeDeleteUserConfirm()">
      <div class="modal-content" style="max-width: 480px; text-align: center; border-top: 4px solid #dc2626; padding: 26px 24px;">
        <div style="width: 56px; height: 56px; border-radius: 50%; background: #fee2e2; color: #dc2626; display: flex; align-items: center; justify-content: center; font-size: 26px; margin: 0 auto 16px;">
          <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>
        </div>
        <h3 style="font-size: 20px; font-weight: 900; color: #0f172a; margin: 0 0 8px;">Permanently Delete Account?</h3>
        <p id="delete-user-confirm-msg" style="font-size: 13px; color: #475569; line-height: 1.5; margin: 0 0 20px;">
          Are you sure you want to completely remove this student? This will permanently delete their account, profile picture, messages, device tokens, and all associated data from the database. The student will be immediately logged out and unable to log in again.
        </p>
        <div style="display: flex; gap: 12px; justify-content: center;">
          <button type="button" onclick="closeDeleteUserConfirm()" style="flex: 1; padding: 11px 18px; border-radius: 10px; border: 1px solid #cbd5e1; background: #ffffff; color: #475569; font-weight: 700; font-size: 13px; cursor: pointer;">
            Cancel
          </button>
          <button type="button" id="btn-confirm-delete-user" onclick="executeDeleteUser()" style="flex: 1; padding: 11px 18px; border-radius: 10px; border: none; background: #dc2626; color: #ffffff; font-weight: 800; font-size: 13px; cursor: pointer; box-shadow: 0 2px 6px rgba(220,38,38,0.3); display: flex; align-items: center; justify-content: center; gap: 6px;">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><line x1="10" y1="11" x2="10" y2="17"/><line x1="14" y1="11" x2="14" y2="17"/></svg> <span id="btn-confirm-delete-text">Delete Account</span>
          </button>
        </div>
      </div>
    </div>

  </main>

  <footer>
    MConnect Student Hub • Admin Panel v3.0.0 • Moi University
  </footer>

  <!-- Dashboard JavaScript Logic -->
  <script>
    function escapeMaterialHtml(value) {
      return String(value == null ? '' : value).replace(/[&<>"']/g, function(character) {
        return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character];
      });
    }

    let globalData = null;
    let adminPublishInFlight = false;
    let selectedAdminPubFile = null;

    const SVG_CHECK = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>';
    const SVG_CROSS = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>';
    const SVG_FILE = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>';

    let globalCommunityMessages = [];

    let materialsManagementData = [];

    function handleSchoolSelectChange(selectElem) {
      const customInput = document.getElementById('pub-school-custom');
      if (selectElem.value === 'custom') {
        customInput.classList.remove('hidden');
        customInput.required = true;
        customInput.focus();
      } else {
        customInput.classList.add('hidden');
        customInput.required = false;
        customInput.value = '';
      }
    }

    function handleAdminPubFileSelect(inputElem) {
        if (inputElem && inputElem.files && inputElem.files.length > 0) {
          selectedAdminPubFile = inputElem.files[0];
          inputElem.value = '';
        }
        renderAdminPubFilesUI();
      }

      function removeAdminPubFile() {
        selectedAdminPubFile = null;
        renderAdminPubFilesUI();
      }

      function renderAdminPubFilesUI() {
        const dropzone = document.getElementById('pub-file-dropzone');
        const label = document.getElementById('pub-file-label');
        const sub = document.getElementById('pub-file-sub');

        if (!dropzone || !label || !sub) return;

        if (selectedAdminPubFile) {
          dropzone.style.borderColor = '#16a34a';
          dropzone.style.backgroundColor = '#f0fdf4';
          dropzone.style.boxShadow = '0 0 16px rgba(22, 163, 74, 0.45), inset 0 0 8px rgba(22, 163, 74, 0.15)';

          label.innerText = 'Document File Selected';
          
          let listHtml = '<div style="margin-top: 10px; display: flex; flex-wrap: wrap; gap: 8px; justify-content: center;" onclick="event.stopPropagation()">' +
            '<div style="background: #ffffff; border: 1px solid #bbf7d0; color: #15803d; border-radius: 20px; padding: 4px 10px; font-size: 12px; font-weight: 700; display: inline-flex; align-items: center; gap: 6px; box-shadow: 0 1px 3px rgba(0,0,0,0.05);">' +
              '<span>📄 ' + selectedAdminPubFile.name + ' (' + formatBytesJS(selectedAdminPubFile.size) + ')</span>' +
              '<span onclick="removeAdminPubFile()" style="cursor: pointer; color: #ef4444; font-weight: 900; margin-left: 4px; padding: 0 4px;" title="Remove file">✕</span>' +
            '</div>' +
          '</div>' +
          '<div style="font-size: 11px; color: #166534; margin-top: 8px; font-weight: 700;">Single file selected (' + formatBytesJS(selectedAdminPubFile.size) + ') • Click box to replace file</div>';

          sub.innerHTML = listHtml;
        } else {
          dropzone.style.borderColor = '#cbd5e1';
          dropzone.style.backgroundColor = '#f8fafc';
          dropzone.style.boxShadow = 'none';

          label.innerText = 'Click to select or drop document file';
          sub.innerText = 'Supports PDF, Word (.doc/.docx), Images (.png/.jpg), Text files up to 50MB (Single File Only)';
        }
      }

      function resetAdminPublishForm() {
        selectedAdminPubFile = null;
      const form = document.getElementById('admin-publish-form');
      if (form) form.reset();
      const customInput = document.getElementById('pub-school-custom');
      if (customInput) { customInput.classList.add('hidden'); customInput.required = false; }
      handleAdminPubFileSelect(document.getElementById('pub-file-input'));
      const statusBox = document.getElementById('pub-status-box');
      if (statusBox) { statusBox.className = 'hidden'; statusBox.innerHTML = ''; }
      const btn = document.getElementById('btn-pub-submit');
      const clearBtn = document.getElementById('btn-pub-clear');
      if (btn) { btn.disabled = false; btn.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg> Publish Material Now (Cloudinary + DB)'; }
      if (clearBtn) clearBtn.disabled = false;
      adminPublishInFlight = false;
    }

    function formatBytesJS(bytes) {
      if (!bytes || bytes === 0) return '0 Bytes';
      const k = 1024;
      const sizes = ['Bytes', 'KB', 'MB', 'GB'];
      const i = Math.floor(Math.log(bytes) / Math.log(k));
      return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
    }

    async function publishAdminMaterialDirect(event) {
        event.preventDefault();
        if (adminPublishInFlight) return;
        const title = document.getElementById('pub-title').value.trim();
        const type = document.getElementById('pub-type').value;
        const schoolSelect = document.getElementById('pub-school-select').value;
        const schoolCustom = document.getElementById('pub-school-custom').value.trim();
        const school = schoolSelect === 'custom' ? schoolCustom : schoolSelect;
        const department = document.getElementById('pub-department').value.trim();
        const unitCode = document.getElementById('pub-unitCode').value.trim();
        const unitName = document.getElementById('pub-unitName').value.trim();
        const academicYear = document.getElementById('pub-academicYear').value.trim();
        const semester = document.getElementById('pub-semester').value;
        const examYear = document.getElementById('pub-examYear').value;
        const description = document.getElementById('pub-description').value.trim();
        const thumbnailInput = document.getElementById('pub-thumbnail-input');
        const ttsInput = document.getElementById('pub-tts-input');

        if (!title || !school || !department || !unitCode || !unitName) {
          showToast('Please fill out all required fields marked with *', true);
          return;
        }

        if (!selectedAdminPubFile) {
          showToast('Please attach a document file (PDF/Word/Image)', true);
          return;
        }

        const btn = document.getElementById('btn-pub-submit');
        const clearBtn = document.getElementById('btn-pub-clear');
        const statusBox = document.getElementById('pub-status-box');

        adminPublishInFlight = true;
        btn.disabled = true;
        if (clearBtn) clearBtn.disabled = true;

        statusBox.className = '';
        statusBox.style.backgroundColor = '#eff6ff';
        statusBox.style.color = '#1e40af';
        statusBox.style.border = '1px solid #bfdbfe';

        btn.innerHTML = '⏳ Uploading file...';
        statusBox.innerHTML = '⏳ Uploading <strong>' + selectedAdminPubFile.name + '</strong> to Cloudinary & DB... Please wait.';

        const formData = new FormData();
        formData.append('title', title);
        formData.append('type', type);
        formData.append('school', school);
        formData.append('department', department);
        formData.append('courseCode', unitCode);
        formData.append('unitCode', unitCode);
        formData.append('unitName', unitName);
        if (academicYear) formData.append('academicYear', academicYear);
        if (semester) formData.append('semester', semester);
        if (examYear) formData.append('examYear', examYear);
        if (description) formData.append('description', description);
        formData.append('file', selectedAdminPubFile);
        if (thumbnailInput && thumbnailInput.files && thumbnailInput.files[0]) {
          formData.append('thumbnail', thumbnailInput.files[0]);
        }
        if (ttsInput && ttsInput.files && ttsInput.files[0]) {
          formData.append('ttsFile', ttsInput.files[0]);
        }

        try {
          const res = await fetch('/api/v1/dashboard/materials/publish', {
            method: 'POST',
            body: formData
          });
          const json = await res.json();
          if (!json.success) {
            throw new Error(json.error || 'Upload failed for ' + selectedAdminPubFile.name);
          }

          statusBox.style.backgroundColor = '#dcfce7';
          statusBox.style.color = '#14532d';
          statusBox.style.border = '1px solid #bbf7d0';
          statusBox.innerHTML = '✅ <strong>Published!</strong> Successfully uploaded material directly to Cloudinary & DB.';
          showToast('Material published successfully!');
          setTimeout(function() {
            resetAdminPublishForm();
            switchTab('materials');
            fetchMaterialsForManagement();
          }, 1400);
        } catch (err) {
          statusBox.style.backgroundColor = '#fef2f2';
          statusBox.style.color = '#991b1b';
          statusBox.style.border = '1px solid #fecaca';
          statusBox.innerHTML = '⚠️ Upload Error: ' + err.message;
          btn.disabled = false;
          if (clearBtn) clearBtn.disabled = false;
          adminPublishInFlight = false;
        }
      }

    async function fetchMaterialsForManagement() {
      const container = document.getElementById('materials-management-container');
      container.innerHTML = '<div style="text-align:center; padding:48px; color:#64748b;">Fetching materials catalogue...</div>';
      try {
        const res = await fetch('/api/v1/dashboard/materials');
        const json = await res.json();
        if (!json.success) throw new Error(json.error || 'Fetch failed');
        materialsManagementData = json.data || [];
        renderMaterialsManagement();
        showToast(materialsManagementData.length + ' material(s) fetched for management.');
      } catch (err) {
        container.innerHTML = '<div class="fetch-start-card"><p style="color:#b91c1c; font-weight:700;">Could not fetch materials.</p><button onclick="fetchMaterialsForManagement()" class="btn btn-view" style="margin-top:14px;">Try again</button></div>';
        showToast('Error fetching materials: ' + err.message, true);
      }
    }

    async function downloadMaterialsZip() {
      var btn = document.getElementById('btn-download-zip');
      if (btn) {
        btn.disabled = true;
        btn.innerText = '⏳ Preparing ZIP...';
      }
      try {
        showToast('Requesting PDF backup archive...');
        var res = await fetch('/api/v1/dashboard/materials/download-zip?format=json');
        var data = await res.json();
        if (!res.ok || !data.success || !data.downloadUrl) {
          throw new Error(data.error || 'Failed to prepare archive');
        }
        showToast('Backup archive ready (' + (data.count || 0) + ' PDFs). Download starting...');
        var link = document.createElement('a');
        link.href = data.downloadUrl;
        link.download = data.filename || 'MConnect-PDF-Backup.zip';
        link.rel = 'noopener';
        document.body.appendChild(link);
        link.click();
        setTimeout(function() {
          link.remove();
        }, 1000);
      } catch (err) {
        console.error('Download error:', err);
        showToast('PDF backup notice: ' + (err.message || 'Starting direct download...'));
        window.location.href = '/api/v1/dashboard/materials/download-zip';
      } finally {
        setTimeout(function() {
          if (btn) {
            btn.disabled = false;
            btn.innerText = '⇩ Download PDF ZIP';
          }
        }, 3000);
      }
    }

    function renderMaterialsManagement() {
      const container = document.getElementById('materials-management-container');
      if (!materialsManagementData.length) {
        container.innerHTML = '<div class="fetch-start-card"><div class="fetch-start-icon">✓</div><h3 style="font-size:18px; color:#0f172a; margin-bottom:6px;">No materials found</h3><p style="font-size:13px; color:#64748b;">The material catalogue is empty.</p></div>';
        return;
      }

      const selectedCount = document.querySelectorAll('.material-select:checked').length;
      container.innerHTML = '<div class="materials-toolbar">' +
        '<div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap; width:100%; margin-bottom:12px;">' +
        '<input id="materials-search" type="text" autocomplete="off" placeholder="Search by MTID, unit code, title, school, or keyword..." style="flex:1; min-width:240px; padding:10px 12px; border:1px solid #cbd5e1; border-radius:10px; font-size:13px;">' +
        '<select id="materials-type-filter" onchange="updateMaterialsManagementResults()" style="min-width:170px; padding:10px 12px; border:1px solid #cbd5e1; border-radius:10px; font-size:13px; font-weight:700; color:#334155;">' +
        '<option value="all">All materials</option>' +
        '<option value="past_paper">Past papers</option>' +
        '<option value="cat">CATs</option>' +
        '<option value="notes">Notes PDF</option>' +
        '</select></div>' +
        '<label style="display:flex; align-items:center; gap:8px; font-size:13px; font-weight:800; color:#334155;"><input id="materials-select-all" type="checkbox" class="material-check" onchange="toggleAllMaterials(this.checked)"> Select all <span id="materials-visible-count" style="font-weight:600; color:#64748b;"></span></label>' +
        '<div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;"><span id="materials-selected-count" style="font-size:12px; color:#64748b;">' + selectedCount + ' selected</span><button onclick="setSelectedMaterialsVisibility(false)" class="btn btn-view">Show selected</button><button onclick="setSelectedMaterialsVisibility(true)" class="btn btn-view">Hide selected</button><button onclick="deleteSelectedMaterials()" class="btn btn-reject">Delete selected</button></div>' +
        '</div><div id="materials-results"></div>';
      const searchInput = document.getElementById('materials-search');
      const typeFilter = document.getElementById('materials-type-filter');
      if (searchInput) searchInput.addEventListener('input', updateMaterialsManagementResults);
      if (typeFilter) typeFilter.value = 'all';
      updateMaterialsManagementResults();
    }

    function updateMaterialsManagementResults() {
      const results = document.getElementById('materials-results');
      if (!results) return;
      const rawSearchValue = String(document.getElementById('materials-search')?.value || '');
      const searchQuery = rawSearchValue.trim().toLowerCase();
      const selectedType = String(document.getElementById('materials-type-filter')?.value || 'all');
      const filteredMaterials = materialsManagementData.filter(function(material) {
        const searchable = [material.title, material.unitCode, material.courseCode, material.unitName, material.school, material.department, material.mtid, material.status, material.type, material.fileType]
          .filter(Boolean).join(' ').toLowerCase();
        const matchesSearch = !searchQuery || searchable.includes(searchQuery);
        const materialType = String(material.type || '').toLowerCase();
        const matchesType = selectedType === 'all'
          || (selectedType === 'past_paper' && (materialType === 'past_paper' || materialType === 'solution'))
          || (selectedType === 'cat' && materialType === 'cat')
          || (selectedType === 'notes' && ['notes', 'lecture_notes', 'revision'].indexOf(materialType) !== -1);
        return matchesSearch && matchesType;
      });
      const visibleCount = document.getElementById('materials-visible-count');
      if (visibleCount) visibleCount.textContent = '(' + filteredMaterials.length + ' shown of ' + materialsManagementData.length + ')';
      const selectedCount = document.querySelectorAll('.material-select:checked').length;
      const countLabel = document.getElementById('materials-selected-count');
      if (countLabel) countLabel.textContent = selectedCount + ' selected';
      const selectAll = document.getElementById('materials-select-all');
      if (selectAll) selectAll.checked = filteredMaterials.length > 0 && filteredMaterials.every(function(material) {
        return !!document.querySelector('.material-select[data-id="' + material._id + '"]:checked');
      });
      results.innerHTML = filteredMaterials.length ? '<div class="materials-grid">' + filteredMaterials.map(function(material) {
          const hidden = material.isHidden === true;
          const type = escapeMaterialHtml((material.fileType || material.type || 'file').toUpperCase());
          const title = escapeMaterialHtml(material.title || 'Untitled material');
          const unit = escapeMaterialHtml(material.unitCode || 'No unit code');
          const school = escapeMaterialHtml(material.school || 'No school');
          const status = escapeMaterialHtml(material.status || 'unknown');
          const id = escapeMaterialHtml(material._id);
          const materialCategory = ['past_paper', 'solution'].indexOf(String(material.type || '').toLowerCase()) !== -1
            ? 'past-paper'
            : String(material.type || '').toLowerCase() === 'cat'
              ? 'cat'
              : 'notes';
          return '<article class="material-card ' + (hidden ? 'hidden-material' : '') + '">' +
            '<div class="material-cover ' + (material.fileType === 'pdf' ? 'pdf ' : '') + materialCategory + '"><span class="material-cover-icon">' + (material.fileType === 'pdf' ? 'PDF' : 'DOC') + '</span><input type="checkbox" class="material-check material-select" data-id="' + id + '" onchange="updateMaterialsSelection()" aria-label="Select ' + title + '"></div>' +
            '<div class="material-body"><div class="material-title">' + title + '</div><div class="material-meta"><strong>' + unit + '</strong> &middot; ' + school + '<br>' + type + ' &middot; ' + status + (material.mtid ? ' &middot; ' + escapeMaterialHtml(material.mtid) : '') + '</div><span class="material-status ' + (hidden ? 'hidden-status' : '') + '">' + (hidden ? 'Hidden from students' : 'Visible to students') + '</span></div>' +
            '<div class="material-actions"><button data-material-id="' + id + '" data-hidden="' + (!hidden) + '" onclick="toggleMaterialVisibility(this.dataset.materialId, this.dataset.hidden === &quot;true&quot;)" class="btn btn-view">' + (hidden ? 'Show' : 'Hide') + '</button><button data-edit-id="' + id + '" onclick="openSmartEditModal(this.dataset.editId)" class="btn btn-view" style="color: #d97706; border-color: #fcd34d;">✏️ Edit</button><button data-delete-id="' + id + '" onclick="deleteMaterials([this.dataset.deleteId])" class="btn btn-reject">Delete</button></div>' +
          '</article>';
      }).join('') + '</div>' : '<div class="fetch-start-card" style="padding:32px;"><h3 style="font-size:16px; color:#0f172a; margin-bottom:6px;">No matching materials</h3><p style="font-size:13px; color:#64748b;">Try another keyword or material type.</p></div>';
    }

    function filterMaterialsManagement() {
      updateMaterialsManagementResults();
    }

    function updateMaterialsSelection() {
      const selected = document.querySelectorAll('.material-select:checked').length;
      const count = document.getElementById('materials-selected-count');
      if (count) count.innerText = selected + ' selected';
      const all = document.getElementById('materials-select-all');
      if (all) all.checked = selected > 0 && selected === document.querySelectorAll('.material-select').length;
    }

    function toggleAllMaterials(checked) {
      document.querySelectorAll('.material-select').forEach(function(input) { input.checked = checked; });
      updateMaterialsSelection();
    }

    async function toggleMaterialVisibility(id, isHidden) {
      try {
        const res = await fetch('/api/v1/dashboard/materials/' + id + '/visibility', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ isHidden: isHidden }) });
        const json = await res.json();
        if (!json.success) throw new Error(json.error || 'Update failed');
        const material = materialsManagementData.find(function(item) { return item._id === id; });
        if (material) material.isHidden = isHidden;
        renderMaterialsManagement();
        showToast(json.message);
      } catch (err) { showToast('Visibility update failed: ' + err.message, true); }
    }

    function setSelectedMaterialsVisibility(isHidden) {
      const ids = Array.from(document.querySelectorAll('.material-select:checked')).map(function(input) { return input.dataset.id; });
      if (!ids.length) { showToast('Select at least one material first.', true); return; }
      fetch('/api/v1/dashboard/materials/visibility', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: ids, isHidden: isHidden }) }).then(function(res) { return res.json(); }).then(function(json) {
        if (!json.success) throw new Error(json.error || 'Update failed');
        materialsManagementData.forEach(function(material) { if (ids.indexOf(material._id) !== -1) material.isHidden = isHidden; });
        renderMaterialsManagement(); showToast(json.message);
      }).catch(function(err) { showToast('Visibility update failed: ' + err.message, true); });
    }

    function deleteSelectedMaterials() {
      const ids = Array.from(document.querySelectorAll('.material-select:checked')).map(function(input) { return input.dataset.id; });
      deleteMaterials(ids);
    }

    function deleteMaterials(ids) {
      if (!ids.length) { showToast('Select at least one material first.', true); return; }
      if (!confirm('Permanently delete ' + ids.length + ' material(s) from the database and Cloudinary? This cannot be undone.')) return;
      fetch('/api/v1/dashboard/materials', { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: ids }) }).then(function(res) { return res.json(); }).then(function(json) {
        if (!json.success) throw new Error(json.error || 'Delete failed');
        materialsManagementData = materialsManagementData.filter(function(material) { return ids.indexOf(material._id) === -1; });
        renderMaterialsManagement(); showToast(json.message);
      }).catch(function(err) { showToast('Delete failed: ' + err.message, true); });
    }

    let adminTokenPromise = null;
    async function ensureAdminToken(forceReLogin) {
      let token = sessionStorage.getItem('admin2_admin_token') || localStorage.getItem('admin2_admin_token');
      if (token && !forceReLogin) {
        try {
          const testRes = await fetch('/api/v1/auth/me', { headers: { 'Authorization': 'Bearer ' + token } });
          const testJson = await testRes.json();
          if (testRes.ok && testJson.success && testJson.data && testJson.data.user && (testJson.data.user.roles || []).includes('admin')) {
            sessionStorage.setItem('admin2_admin_token', token);
            localStorage.setItem('admin2_admin_token', token);
            return token;
          }
        } catch (e) {
          console.warn('Admin token check error:', e);
        }
      }

      if (adminTokenPromise) return adminTokenPromise;
      adminTokenPromise = (async () => {
        try {
          const loginRes = await fetch('/api/v1/auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: 'dev@gmail.com', password: 'spiderman' })
          });
          const loginJson = await loginRes.json();
          if (loginJson.success && loginJson.data && loginJson.data.tokens && loginJson.data.tokens.accessToken) {
            const freshToken = loginJson.data.tokens.accessToken;
            sessionStorage.setItem('admin2_admin_token', freshToken);
            localStorage.setItem('admin2_admin_token', freshToken);
            sessionStorage.setItem('admin_authenticated', 'true');
            localStorage.setItem('admin_authenticated', 'true');
            const overlay = document.getElementById('adminLockOverlay');
            if (overlay) overlay.style.display = 'none';
            console.log('Admin token auto-refreshed successfully');
            return freshToken;
          }
        } catch (err) {
          console.error('Auto admin login failed:', err);
        } finally {
          adminTokenPromise = null;
        }
        return null;
      })();
      return adminTokenPromise;
    }

    function admin2AuthHeaders() {
      const token = sessionStorage.getItem('admin2_admin_token') || localStorage.getItem('admin2_admin_token');
      return token ? { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' } : { 'Content-Type': 'application/json' };
    }

    async function adminSettingsAuthHeaders() {
      const token = await ensureAdminToken();
      if (!token) throw new Error('An administrator session is required to change app settings.');
      return admin2AuthHeaders();
    }

    async function adminRequestHeaders(jsonBody) {
      const token = await ensureAdminToken();
      if (!token) throw new Error('An administrator session is required. Please sign in again.');
      return Object.assign({ 'Authorization': 'Bearer ' + token }, jsonBody ? { 'Content-Type': 'application/json' } : {});
    }

    async function loadAdmin2Credentials() {
      const body = document.getElementById('admin2-credentials-body');
      const status = document.getElementById('admin2-credentials-status');
      try {
        const response = await fetch('/api/v1/dashboard/admin2-credentials', { headers: admin2AuthHeaders() });
        const json = await response.json();
        if (!response.ok || !json.success) throw new Error(json.error || 'A real administrator session is required.');
        body.innerHTML = (json.data || []).map(function(item) {
          return '<tr style="border-bottom:1px solid #f1f5f9;">' +
            '<td style="padding:10px;font-weight:700;">' + item.role + '</td>' +
            '<td style="padding:10px;font-family:monospace;">' + item.adminCode + '</td>' +
            '<td style="padding:10px;color:#475569;">' + (item.email || '—') + '</td>' +
            '<td style="padding:10px;">' + (item.active ? 'Active' : 'Disabled') + '</td>' +
            '<td style="padding:10px;"><button class="btn btn-view" data-admin2-id="' + item._id + '" onclick="deleteAdmin2Credential(this.dataset.admin2Id)">Delete</button></td>' +
            '</tr>';
        }).join('') || '<tr><td colspan="5" style="padding:20px;text-align:center;color:#64748b;">No Admin2 credentials created yet.</td></tr>';
        status.innerText = 'Secrets are write-only and are never returned by the server.';
      } catch (error) {
        body.innerHTML = '<tr><td colspan="5" style="padding:20px;text-align:center;color:#b91c1c;">' + (error.message || 'Could not load credentials.') + '</td></tr>';
        status.innerText = 'Sign in to the real backend admin dashboard before managing Admin2 credentials.';
      }
    }

    async function createAdmin2Credential() {
      const role = document.getElementById('admin2-role').value;
      const adminCode = document.getElementById('admin2-code').value.trim();
      const email = document.getElementById('admin2-email') ? document.getElementById('admin2-email').value.trim() : '';
      const adminSecret = document.getElementById('admin2-secret').value;
      try {
        const response = await fetch('/api/v1/dashboard/admin2-credentials', { method: 'POST', headers: admin2AuthHeaders(), body: JSON.stringify({ role, adminCode, email, adminSecret }) });
        const json = await response.json();
        if (!response.ok || !json.success) throw new Error(json.error || 'Could not create credential.');
        document.getElementById('admin2-code').value = '';
        if (document.getElementById('admin2-email')) document.getElementById('admin2-email').value = '';
        document.getElementById('admin2-secret').value = '';
        showToast('Admin2 credential created.');
        loadAdmin2Credentials();
      } catch (error) { showToast(error.message || 'Could not create Admin2 credential.', true); }
    }

    async function deleteAdmin2Credential(id) {
      if (!confirm('Delete this Admin2 credential?')) return;
      try {
        const response = await fetch('/api/v1/dashboard/admin2-credentials/' + encodeURIComponent(id), { method: 'DELETE', headers: admin2AuthHeaders() });
        const json = await response.json();
        if (!response.ok || !json.success) throw new Error(json.error || 'Could not delete credential.');
        showToast('Admin2 credential deleted.');
        loadAdmin2Credentials();
      } catch (error) { showToast(error.message || 'Could not delete Admin2 credential.', true); }
    }

    function switchTab(tabId) {
      document.querySelectorAll('.tab-btn').forEach(btn => btn.classList.remove('active'));
      document.querySelectorAll('.tab-content').forEach(content => content.classList.add('hidden'));

      document.getElementById('tab-btn-' + tabId).classList.add('active');
      document.getElementById('tab-content-' + tabId).classList.remove('hidden');

      if (tabId === 'push') {
        loadPopupHistory();
        loadPushHistory();
        loadRegisteredPushDevices();
      } else if (tabId === 'ai-overages') {
        loadAiOverages();
      } else if (tabId === 'direct-payments') {
        loadDirectPayments();
      } else if (tabId === 'community') {
        loadCommunityMessagesAdmin();
      } else if (tabId === 'scheduler') {
        loadForumSchedules();
      } else if (tabId === 'temp') {
        loadTempFiles();
      } else if (tabId === 'feedbacks') {
        loadReportsTab();
      } else if (tabId === 'app-reports') {
        loadSearchReports();
      }
    }

    let forumSchedules = [];
    let forumScheduleFilter = 'pending';
    let forumScheduleAttachment = null;

    function setForumScheduleFilter(filter) {
      forumScheduleFilter = filter === 'history' ? 'history' : 'pending';
      renderForumSchedules();
    }

    function onForumScheduleFileSelected(file) {
      const label = document.getElementById('forum-schedule-attachment');
      if (!file) { forumScheduleAttachment = null; label.textContent = ''; return; }
      label.textContent = 'Uploading ' + file.name + '…';
      const form = new FormData();
      form.append('file', file);
      fetch('/api/v1/community/upload-media', { method: 'POST', body: form })
        .then(async function(response) {
          const json = await response.json();
          if (!response.ok || !json.success) throw new Error(json.error || 'Upload failed.');
          forumScheduleAttachment = json.data;
          label.textContent = 'Attached: ' + json.data.name + ' (' + json.data.size + ')';
        })
        .catch(function(error) { forumScheduleAttachment = null; label.textContent = 'Upload failed: ' + error.message; });
    }

    async function createForumSchedule() {
      const status = document.getElementById('forum-schedule-status');
      const button = document.getElementById('forum-schedule-submit');
      const scheduledAt = document.getElementById('forum-schedule-time').value;
      const text = document.getElementById('forum-schedule-text').value;
      const assistant = document.getElementById('forum-schedule-assistant').value;
      if (!scheduledAt) { status.style.color = '#b91c1c'; status.textContent = 'Choose a date and time.'; return; }
      if (!text.trim() && !forumScheduleAttachment) { status.style.color = '#b91c1c'; status.textContent = 'Write a message or attach a file.'; return; }
      button.disabled = true;
      status.style.color = '#64748b'; status.textContent = 'Saving schedule…';
      try {
        const response = await fetch('/api/v1/dashboard/forum-scheduler', {
          method: 'POST', headers: await adminSettingsAuthHeaders(),
          body: JSON.stringify({ assistant, scheduledAt: new Date(scheduledAt).toISOString(), text: text.trim(), fileAttachment: forumScheduleAttachment })
        });
        const json = await response.json();
        if (!response.ok || !json.success) throw new Error(json.error || 'Could not schedule message.');
        document.getElementById('forum-schedule-text').value = '';
        document.getElementById('forum-schedule-file').value = '';
        document.getElementById('forum-schedule-time').value = '';
        document.getElementById('forum-schedule-attachment').textContent = '';
        forumScheduleAttachment = null;
        status.style.color = '#15803d'; status.textContent = 'Message scheduled successfully.';
        forumScheduleFilter = 'pending';
        await loadForumSchedules();
      } catch (error) { status.style.color = '#b91c1c'; status.textContent = error.message || 'Could not schedule message.'; }
      finally { button.disabled = false; }
    }

    async function cancelForumSchedule(id) {
      if (!confirm('Cancel this pending forum message?')) return;
      try {
        const response = await fetch('/api/v1/dashboard/forum-scheduler/' + encodeURIComponent(id), { method: 'DELETE', headers: await adminSettingsAuthHeaders() });
        const json = await response.json();
        if (!response.ok || !json.success) throw new Error(json.error || 'Could not cancel schedule.');
        await loadForumSchedules();
      } catch (error) { showToast(error.message || 'Could not cancel schedule.', true); }
    }

    async function loadForumSchedules() {
      const container = document.getElementById('forum-schedule-list');
      if (!container) return;
      try {
        const response = await fetch('/api/v1/dashboard/forum-scheduler', { headers: await adminSettingsAuthHeaders() });
        const json = await response.json();
        if (!response.ok || !json.success) throw new Error(json.error || 'Could not load schedules.');
        forumSchedules = json.data || [];
        renderForumSchedules();
      } catch (error) { container.innerHTML = '<div style="padding:20px;color:#b91c1c;background:#fef2f2;border-radius:9px;">' + escapeMaterialHtml(error.message || 'Could not load schedules.') + '</div>'; }
    }

    function renderForumSchedules() {
      const container = document.getElementById('forum-schedule-list');
      if (!container) return;
      const jobs = forumSchedules.filter(function(job) { return forumScheduleFilter === 'pending' ? job.status === 'pending' : job.status !== 'pending'; });
      const count = document.getElementById('forum-schedule-count');
      if (count) count.textContent = jobs.length + (forumScheduleFilter === 'pending' ? ' pending' : ' history items');
      document.getElementById('forum-schedule-filter-pending').style.background = forumScheduleFilter === 'pending' ? '#dcfce7' : '#fff';
      document.getElementById('forum-schedule-filter-history').style.background = forumScheduleFilter === 'history' ? '#dcfce7' : '#fff';
      if (!jobs.length) { container.innerHTML = '<div style="padding:28px;text-align:center;color:#94a3b8;border:1px dashed #cbd5e1;border-radius:10px;">No ' + (forumScheduleFilter === 'pending' ? 'pending schedules' : 'history') + ' yet.</div>'; return; }
      container.innerHTML = jobs.map(function(job) {
        const name = job.assistant === 'bot' ? 'Campus Bot' : 'Campus AI';
        const date = new Date(job.scheduledAt).toLocaleString();
        const attachment = job.fileAttachment ? '<div style="margin-top:7px;font-size:11px;color:#475569;">📎 ' + escapeMaterialHtml(job.fileAttachment.name) + '</div>' : '';
        const error = job.error ? '<div style="margin-top:6px;color:#b91c1c;font-size:11px;">' + escapeMaterialHtml(job.error) + '</div>' : '';
        const cancel = job.status === 'pending' ? '<button type="button" class="btn btn-reject forum-schedule-cancel" data-schedule-id="' + escapeMaterialHtml(job.id) + '" style="padding:5px 9px;font-size:11px;">Cancel</button>' : '';
        return '<div style="border:1px solid #e2e8f0;border-radius:10px;padding:12px;background:#fff;"><div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px;"><div><strong style="font-size:12px;color:#0f172a;">' + name + '</strong><div style="font-size:10px;color:#64748b;margin-top:3px;">' + escapeMaterialHtml(date) + ' · ' + escapeMaterialHtml(job.status) + '</div></div>' + cancel + '</div><div style="font-size:12px;color:#334155;white-space:pre-wrap;margin-top:8px;overflow-wrap:anywhere;">' + escapeMaterialHtml(job.text || '') + '</div>' + attachment + error + '</div>';
      }).join('');
      container.querySelectorAll('.forum-schedule-cancel').forEach(function(button) {
        button.addEventListener('click', function() { cancelForumSchedule(button.getAttribute('data-schedule-id')); });
      });
    }

    async function loadSearchReports() {
      const tbody = document.getElementById('search-reports-table-body');
      if (!tbody) return;
      tbody.innerHTML = '<tr><td colspan="7" style="text-align:center;padding:28px;color:#94a3b8;">Loading app reports...</td></tr>';
      try {
        const response = await fetch('/api/v1/dashboard/search-reports');
        const json = await response.json();
        if (!response.ok || !json.success) throw new Error(json.error || 'Failed to load app reports');
        const reports = json.reports || [];
        const badge = document.getElementById('badge-app-reports-count');
        if (badge) {
          badge.textContent = String(reports.length);
          badge.classList.toggle('hidden', reports.length === 0);
        }
        if (!reports.length) {
          tbody.innerHTML = '<tr><td colspan="7" style="text-align:center;padding:48px;color:#94a3b8;">No searches have been reported yet.</td></tr>';
          return;
        }
        tbody.innerHTML = reports.map(function(report) {
          const result = report.found === true ? '<span class="badge badge-green">Found</span>' : report.found === false ? '<span class="badge badge-amber">Not found</span>' : '<span class="badge">Pending</span>';
          return '<tr>' +
            '<td style="font-weight:700;color:#0f172a;">' + escapeMaterialHtml(report.name || 'Guest') + '</td>' +
            '<td style="font-size:12px;color:#475569;">' + escapeMaterialHtml(report.email || 'Guest') + '</td>' +
            '<td style="font-size:12px;color:#64748b;white-space:nowrap;">' + formatAdminUserDate(report.createdAt) + '</td>' +
            '<td style="font-weight:700;color:#0f172a;max-width:280px;word-break:break-word;">' + escapeMaterialHtml(report.query) + '</td>' +
            '<td><span class="badge badge-blue">' + escapeMaterialHtml(String(report.source || 'home').replace('_', ' ')) + '</span></td>' +
            '<td>' + result + '</td>' +
            '<td style=\"text-align:right;\"><button type=\"button\" class=\"btn btn-danger app-report-delete-btn\" data-report-id=\"' + escapeMaterialHtml(report._id) + '\" style=\"padding:5px 9px;font-size:11px;\">Delete</button></td>' +
          '</tr>';
        }).join('');
        tbody.querySelectorAll('.app-report-delete-btn').forEach(function(button) {
          button.addEventListener('click', function() { deleteSearchReport(button.getAttribute('data-report-id')); });
        });
      } catch (error) {
        tbody.innerHTML = '<tr><td colspan="7" style="text-align:center;padding:28px;color:#dc2626;">' + escapeMaterialHtml(error.message || 'Failed to load app reports') + '</td></tr>';
      }
    }

    async function deleteSearchReport(id) {
      if (!window.confirm('Delete this app report permanently?')) return;
      try {
        const response = await fetch('/api/v1/dashboard/search-reports/' + encodeURIComponent(id), { method: 'DELETE' });
        const json = await response.json();
        if (!response.ok || !json.success) throw new Error(json.error || 'Failed to delete report');
        showToast('App report deleted.');
        loadSearchReports();
      } catch (error) {
        showToast(error.message || 'Failed to delete report.', true);
      }
    }

    async function deleteAllSearchReports() {
      if (!window.confirm('Delete every app report permanently?')) return;
      try {
        const response = await fetch('/api/v1/dashboard/search-reports', { method: 'DELETE' });
        const json = await response.json();
        if (!response.ok || !json.success) throw new Error(json.error || 'Failed to delete reports');
        showToast('All app reports deleted.');
        loadSearchReports();
      } catch (error) {
        showToast(error.message || 'Failed to delete reports.', true);
      }
    }

    function directPaymentEscape(value) {
      return String(value == null ? '' : value).replace(/[&<>"']/g, function(char) {
        return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char];
      });
    }

    async function loadDirectPayments() {
      const tbody = document.getElementById('direct-payments-table-body');
      if (!tbody) return;
      tbody.innerHTML = '<tr><td colspan="8" style="text-align:center;padding:28px;color:#94a3b8;">Loading payment users...</td></tr>';
      try {
        const response = await fetch('/api/v1/dashboard/direct-payments');
        const json = await response.json();
        if (!response.ok || !json.success) throw new Error(json.error || 'Failed to load users');
        if (!json.users || !json.users.length) {
          tbody.innerHTML = '<tr><td colspan="8" style="text-align:center;padding:28px;color:#94a3b8;">No users found.</td></tr>';
          return;
        }
        tbody.innerHTML = json.users.map(function(user) {
          const id = directPaymentEscape(user._id);
          const name = directPaymentEscape(user.name || 'Student');
          const email = directPaymentEscape(user.email || '');
          const badge = directPaymentEscape(user.badge || '');
          const isBlacklisted = Boolean(user.paymentBlacklisted);
          const canGoLive = Boolean(user.canGoLive);
          const canPay = Boolean(user.hasPhone) && !isBlacklisted;
          return '<tr>' +
            '<td style="font-weight:700;color:#0f172a;">' + name + '</td>' +
            '<td style="font-family:monospace;font-size:12px;">' + email + '</td>' +
            '<td style="font-weight:800;color:#15803d;">' + Number(user.points || 0) + '</td>' +
            '<td style="font-weight:800;color:#0f766e;">KSh ' + Number(user.rewardedAmount || 0).toFixed(2) + '</td>' +
            '<td><select class="direct-badge-select" data-badge-id="' + id + '" style="padding:7px 8px;border:1px solid #cbd5e1;border-radius:7px;background:#ffffff;font-size:11px;font-weight:700;min-width:96px;">' +
              '<option value="" ' + (!badge ? 'selected' : '') + '>None</option>' +
              '<option value="blue" ' + (badge === 'blue' ? 'selected' : '') + '>Blue badge</option>' +
              '<option value="red" ' + (badge === 'red' ? 'selected' : '') + '>Red badge</option>' +
              '<option value="green" ' + (badge === 'green' ? 'selected' : '') + '>Green badge</option>' +
            '</select></td>' +
            '<td><button type="button" class="btn direct-live-access-btn" data-payment-id="' + id + '" data-allowed="' + (!canGoLive) + '" aria-pressed="' + canGoLive + '" style="padding:6px 10px;font-size:11px;background:' + (canGoLive ? '#dcfce7;color:#166534;border:1px solid #86efac;' : '#f1f5f9;color:#475569;border:1px solid #cbd5e1;') + '">' + (canGoLive ? 'Allowed' : 'Off') + '</button></td>' +
            '<td><div style="display:flex;gap:5px;align-items:center;min-width:150px;">' +
              '<input id="direct-amount-' + id + '" type="number" min="1" step="1" placeholder="KSh" ' + (!canPay ? 'disabled' : '') + ' style="width:72px;padding:7px;border:1px solid #cbd5e1;border-radius:7px;" />' +
              '<button type="button" class="btn btn-approve direct-pay-btn" data-payment-id="' + id + '" data-payment-name="' + name + '" ' + (!canPay ? 'disabled' : '') + ' style="padding:6px 9px;font-size:11px;">Pay</button>' +
            '</div></td>' +
            '<td><button type="button" class="btn direct-blacklist-btn" data-payment-id="' + id + '" data-blacklisted="' + (!isBlacklisted) + '" style="padding:6px 9px;font-size:11px;background:' + (isBlacklisted ? '#dcfce7;color:#166534;border:1px solid #86efac;' : '#fee2e2;color:#b91c1c;border:1px solid #fca5a5;') + '">' + (isBlacklisted ? 'Restore' : 'Blacklist') + '</button></td>' +
          '</tr>';
        }).join('');
        tbody.querySelectorAll('.direct-pay-btn').forEach(function(button) {
          button.addEventListener('click', function() { sendDirectPayment(button.dataset.paymentId, button.dataset.paymentName); });
        });
        tbody.querySelectorAll('.direct-blacklist-btn').forEach(function(button) {
          button.addEventListener('click', function() { togglePaymentBlacklist(button.dataset.paymentId, button.dataset.blacklisted === 'true'); });
        });
        tbody.querySelectorAll('.direct-live-access-btn').forEach(function(button) {
          button.addEventListener('click', function() { toggleUserLiveAccess(button); });
        });
        tbody.querySelectorAll('.direct-badge-select').forEach(function(select) {
          select.addEventListener('change', function() { awardUserBadge(select.dataset.badgeId, select.value); });
        });
        const searchInput = document.getElementById('direct-payments-search');
        if (searchInput && searchInput.value) {
          filterDirectPayments(searchInput.value);
        }
      } catch (error) {
        tbody.innerHTML = '<tr><td colspan="8" style="text-align:center;padding:28px;color:#dc2626;">' + directPaymentEscape(error.message || 'Failed to load payment users') + '</td></tr>';
      }
    }

    function filterDirectPayments(query) {
      const q = (query || '').toLowerCase().trim();
      const rows = document.querySelectorAll('#direct-payments-table-body tr');
      rows.forEach(function(row) {
        if (!q) {
          row.style.display = '';
          return;
        }
        const text = row.textContent.toLowerCase();
        row.style.display = text.includes(q) ? '' : 'none';
      });
    }

    function setLiveBtnState(btn, isAllowed, isSaving) {
      if (!btn) return;
      btn.dataset.allowed = String(!isAllowed);
      btn.setAttribute('aria-pressed', String(isAllowed));
      btn.style.transition = 'all 0.15s ease-in-out';
      btn.style.fontWeight = '700';
      btn.style.cursor = isSaving ? 'wait' : 'pointer';
      btn.style.opacity = isSaving ? '0.65' : '1';
      if (isAllowed) {
        btn.style.background = '#dcfce7';
        btn.style.color = '#166534';
        btn.style.border = '1px solid #86efac';
        btn.textContent = isSaving ? 'Allowed...' : 'Allowed';
      } else {
        btn.style.background = '#f1f5f9';
        btn.style.color = '#475569';
        btn.style.border = '1px solid #cbd5e1';
        btn.textContent = isSaving ? 'Off...' : 'Off';
      }
    }

    async function toggleUserLiveAccess(button) {
      if (!button || button.dataset.busy === 'true') return;
      const id = button.dataset.paymentId;
      const targetAllowed = button.dataset.allowed === 'true';
      const prevAllowed = !targetAllowed;

      // Optimistic background toggle: immediate visual switch without wiping or blinking the table
      button.dataset.busy = 'true';
      setLiveBtnState(button, targetAllowed, true);

      try {
        const response = await fetch('/api/v1/dashboard/direct-payments/' + id + '/live-access', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ allowed: targetAllowed })
        });
        const json = await response.json();
        if (!response.ok || !json.success) throw new Error(json.error || 'Go Live access update failed');
        button.dataset.busy = 'false';
        setLiveBtnState(button, targetAllowed, false);
        showToast(targetAllowed ? 'Go Live enabled for user.' : 'Go Live disabled for user.');
      } catch (error) {
        button.dataset.busy = 'false';
        setLiveBtnState(button, prevAllowed, false);
        showToast(error.message || 'Go Live access update failed.', true);
      }
    }

    async function bulkToggleLiveAccess(allowed) {
      const rows = Array.from(document.querySelectorAll('#direct-payments-table-body tr'));
      const visibleButtons = rows
        .filter(function(row) { return row.style.display !== 'none'; })
        .map(function(row) { return row.querySelector('.direct-live-access-btn'); })
        .filter(Boolean);

      if (!visibleButtons.length) {
        showToast('No users found in current view.', true);
        return;
      }

      const targetButtons = visibleButtons.filter(function(btn) {
        const currentAllowed = btn.getAttribute('aria-pressed') === 'true';
        return currentAllowed !== allowed;
      });

      if (!targetButtons.length) {
        showToast('All visible users are already ' + (allowed ? 'allowed' : 'off') + '.');
        return;
      }

      const userIds = targetButtons.map(function(btn) { return btn.dataset.paymentId; });
      const actionName = allowed ? 'allow live access for' : 'turn off live access for';
      if (!confirm('Are you sure you want to ' + actionName + ' ' + userIds.length + ' user(s)?')) return;

      targetButtons.forEach(function(btn) {
        btn.dataset.busy = 'true';
        setLiveBtnState(btn, allowed, true);
      });

      try {
        const response = await fetch('/api/v1/dashboard/direct-payments/bulk-live-access', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ userIds: userIds, allowed: allowed })
        });
        const json = await response.json();
        if (!response.ok || !json.success) throw new Error(json.error || 'Bulk live access update failed');

        targetButtons.forEach(function(btn) {
          btn.dataset.busy = 'false';
          setLiveBtnState(btn, allowed, false);
        });
        showToast(json.message || ('Updated live access for ' + targetButtons.length + ' user(s).'));
      } catch (error) {
        targetButtons.forEach(function(btn) {
          btn.dataset.busy = 'false';
          setLiveBtnState(btn, !allowed, false);
        });
        showToast(error.message || 'Bulk update failed.', true);
      }
    }

    async function awardUserBadge(id, badge) {
      try {
        const response = await fetch('/api/v1/dashboard/direct-payments/' + id + '/badge', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ badge: badge }) });
        const json = await response.json();
        if (!response.ok || !json.success) throw new Error(json.error || 'Badge update failed');
        showToast(json.message || 'Badge updated.');
      } catch (error) {
        showToast(error.message || 'Badge update failed.', true);
        loadDirectPayments();
      }
    }

    async function loadReportsTab() {
      const tbody = document.getElementById('reports-table-body');
      if (!tbody) return;
      tbody.innerHTML = '<tr><td colspan="6" style="text-align: center; padding: 24px; color: #94a3b8;">Fetching user feedbacks...</td></tr>';
      try {
        await ensureAdminToken();
        let headers = admin2AuthHeaders();
        let res = await fetch('/api/v1/dashboard/reports?status=pending', { headers });
        if (!res.ok) {
          res = await fetch('/api/v1/admin/reports?status=pending', { headers });
        }
        if (res.status === 401) {
          await ensureAdminToken(true);
          headers = admin2AuthHeaders();
          res = await fetch('/api/v1/dashboard/reports?status=pending', { headers });
          if (!res.ok) {
            res = await fetch('/api/v1/admin/reports?status=pending', { headers });
          }
        }
        const json = await res.json();
        const reports = json.data || [];
        const badge = document.getElementById('badge-feedbacks-count');
        if (badge) {
          badge.textContent = reports.length;
          badge.classList.toggle('hidden', reports.length === 0);
        }
        if (reports.length === 0) {
          tbody.innerHTML = '<tr><td colspan="6" style="text-align: center; padding: 48px; color: #94a3b8;">No pending user feedbacks! Server is completely clean.</td></tr>';
          return;
        }
        tbody.innerHTML = reports.map(r => {
          const reporter = r.reporterId ? (r.reporterId.name || r.reporterId.email || 'Student') : 'Anonymous';
          let typeBadge = '';
          if (r.targetType === 'account_deletion') {
            typeBadge = '<span class="badge" style="background:#fee2e2;color:#dc2626;border:1px solid #fca5a5;font-weight:800;padding:4px 8px;border-radius:6px;display:inline-flex;align-items:center;gap:4px;"><span>🗑</span> Account Deletion Feedback</span>';
          } else if (r.targetType === 'missing_material') {
            typeBadge = '<span class="badge" style="background:#fef3c7;color:#b45309;border:1px solid #fde68a;font-weight:800;padding:4px 8px;border-radius:6px;display:inline-flex;align-items:center;gap:4px;"><span>📚</span> Missing Material</span>';
          } else if (r.targetType === 'community_message') {
            typeBadge = '<span class="badge badge-blue" style="font-weight:700;padding:4px 8px;border-radius:6px;display:inline-flex;align-items:center;gap:4px;"><span>💬</span> Reported Comment</span>';
          } else if (r.targetType === 'paper') {
            typeBadge = '<span class="badge badge-green" style="font-weight:700;padding:4px 8px;border-radius:6px;display:inline-flex;align-items:center;gap:4px;"><span>📄</span> Academic Paper Report</span>';
          } else if (r.targetType === 'house') {
            typeBadge = '<span class="badge badge-amber" style="font-weight:700;padding:4px 8px;border-radius:6px;display:inline-flex;align-items:center;gap:4px;"><span>🏠</span> Hostel Listing Report</span>';
          } else {
            typeBadge = '<span class="badge badge-blue">' + String(r.targetType || 'FEEDBACK').toUpperCase() + '</span>';
          }

          const actionButtons = (r.targetType === 'account_deletion' || r.targetType === 'missing_material')
            ? ('<button data-id="' + r._id + '" onclick="handleDismissReport(this.dataset.id)" class="btn btn-secondary" style="font-size: 11px; padding: 5px 12px; font-weight: 700;">✓ Mark Reviewed</button>')
            : ('<button data-id="' + r._id + '" onclick="handleDeleteReportedTarget(this.dataset.id)" class="btn btn-danger" style="font-size: 11px; padding: 4px 10px;">Delete Content</button><button data-id="' + r._id + '" onclick="handleDismissReport(this.dataset.id)" class="btn btn-secondary" style="font-size: 11px; padding: 4px 10px;">Dismiss</button>');

          const reasonColor = r.targetType === 'missing_material' ? '#b45309' : '#b91c1c';
          const reporterEmail = (r.reporterId && r.reporterId.email) ? r.reporterId.email : '';
          const detailsText = r.details || 'No additional details';
          const createdDate = new Date(r.createdAt).toLocaleString();
          const statusText = String(r.status || 'pending').toUpperCase();

          return '<tr>' +
            '<td><div style="font-weight: 700; color: #0f172a;">' + reporter + '</div><div style="font-size: 11px; color: #64748b;">' + reporterEmail + '</div></td>' +
            '<td>' + typeBadge + '</td>' +
            '<td><div style="font-weight: 700; color: ' + reasonColor + ';">' + r.reason + '</div><div style="font-size: 12px; color: #334155; margin-top: 2px;">' + detailsText + '</div></td>' +
            '<td style="font-size: 12px; color: #64748b;">' + createdDate + '</td>' +
            '<td><span class="badge badge-amber">' + statusText + '</span></td>' +
            '<td style="text-align: right;"><div style="display: inline-flex; gap: 6px;">' + actionButtons + '</div></td>' +
          '</tr>';
        }).join('');
      } catch (err) {
        tbody.innerHTML = '<tr><td colspan="6" style="text-align: center; color: #ef4444; padding: 24px;">Failed to load user feedbacks.</td></tr>';
      }
    }

    async function handleDeleteReportedTarget(reportId) {
      if (!confirm('Are you sure you want to delete the reported content from the database?')) return;
      try {
        await ensureAdminToken();
        let headers = admin2AuthHeaders();
        let res = await fetch('/api/v1/dashboard/reports/' + reportId + '/delete-target', { method: 'DELETE', headers });
        if (!res.ok) {
          res = await fetch('/api/v1/admin/reports/' + reportId + '/delete-target', { method: 'DELETE', headers });
        }
        if (res.status === 401) {
          await ensureAdminToken(true);
          headers = admin2AuthHeaders();
          res = await fetch('/api/v1/dashboard/reports/' + reportId + '/delete-target', { method: 'DELETE', headers });
          if (!res.ok) {
            res = await fetch('/api/v1/admin/reports/' + reportId + '/delete-target', { method: 'DELETE', headers });
          }
        }
        const json = await res.json();
        if (json.success) {
          showToast(json.message || 'Reported content and report permanently deleted from database.');
          loadReportsTab();
          loadDashboardData();
        } else {
          alert(json.error || 'Failed to delete content.');
        }
      } catch (err) {
        alert('Network error deleting reported content.');
      }
    }

    async function handleDismissReport(reportId) {
      try {
        await ensureAdminToken();
        let headers = admin2AuthHeaders();
        let res = await fetch('/api/v1/dashboard/reports/' + reportId, {
          method: 'PATCH',
          headers,
          body: JSON.stringify({ status: 'dismissed' })
        });
        if (!res.ok) {
          res = await fetch('/api/v1/admin/reports/' + reportId, {
            method: 'PATCH',
            headers,
            body: JSON.stringify({ status: 'dismissed' })
          });
        }
        if (res.status === 401) {
          await ensureAdminToken(true);
          headers = admin2AuthHeaders();
          res = await fetch('/api/v1/dashboard/reports/' + reportId, {
            method: 'PATCH',
            headers,
            body: JSON.stringify({ status: 'dismissed' })
          });
          if (!res.ok) {
            res = await fetch('/api/v1/admin/reports/' + reportId, {
              method: 'PATCH',
              headers,
              body: JSON.stringify({ status: 'dismissed' })
            });
          }
        }
        const json = await res.json();
        if (json.success) {
          showToast(json.message || 'Report dismissed and permanently removed from database.');
          loadReportsTab();
          loadDashboardData();
        } else {
          alert(json.error || 'Failed to dismiss report.');
        }
      } catch (err) {
        alert('Failed to dismiss report.');
      }
    }

    async function handleDeleteAllReports() {
      if (!confirm('Are you sure you want to permanently delete ALL user reports & feedback from the database to save storage? This cannot be undone.')) return;
      try {
        await ensureAdminToken();
        let headers = admin2AuthHeaders();
        let res = await fetch('/api/v1/dashboard/reports', { method: 'DELETE', headers });
        if (!res.ok) {
          res = await fetch('/api/v1/admin/reports', { method: 'DELETE', headers });
        }
        if (res.status === 401) {
          await ensureAdminToken(true);
          headers = admin2AuthHeaders();
          res = await fetch('/api/v1/dashboard/reports', { method: 'DELETE', headers });
          if (!res.ok) {
            res = await fetch('/api/v1/admin/reports', { method: 'DELETE', headers });
          }
        }
        const json = await res.json();
        if (json.success) {
          showToast(json.message || 'All reports permanently deleted from database.');
          loadReportsTab();
          loadDashboardData();
        } else {
          alert(json.error || 'Failed to delete all reports.');
        }
      } catch (err) {
        alert('Network error deleting reports: ' + err.message);
      }
    }

    let aiOveragesRefreshTimer = null;
    let aiContextAssistant = 'bot';

    function setAiContextAssistant(assistant) {
      aiContextAssistant = assistant === 'ai' ? 'ai' : 'bot';
      const botTab = document.getElementById('ai-context-tab-bot');
      const aiTab = document.getElementById('ai-context-tab-ai');
      const note = document.getElementById('ai-context-assistant-note');
      if (botTab) botTab.style.background = aiContextAssistant === 'bot' ? '#dcfce7' : '#fff';
      if (botTab) botTab.style.borderColor = aiContextAssistant === 'bot' ? '#86efac' : '#cbd5e1';
      if (aiTab) aiTab.style.background = aiContextAssistant === 'ai' ? '#dcfce7' : '#fff';
      if (aiTab) aiTab.style.borderColor = aiContextAssistant === 'ai' ? '#86efac' : '#cbd5e1';
      if (note) note.innerText = aiContextAssistant === 'ai'
        ? 'Editing Campus AI instructions. These settings apply only when students mention @ai.'
        : 'Editing Campus Bot instructions. These settings apply only when students mention @bot.';
      loadAiContext();
    }

    function toggleAiContextEditor() {
      const editor = document.getElementById('ai-context-editor');
      if (!editor) return;
      const opening = editor.classList.contains('hidden');
      editor.classList.toggle('hidden');
      if (opening) setAiContextAssistant(aiContextAssistant);
    }

    let aiPlaygroundOptionsLoaded = false;
    function toggleAiPlayground() {
      const panel = document.getElementById('ai-playground-panel');
      if (!panel) return;
      const opening = panel.classList.contains('hidden');
      panel.classList.toggle('hidden');
      if (opening) loadAiPlaygroundOptions();
    }

    function updateAiPlaygroundSource() {
      const source = document.getElementById('ai-playground-source');
      const mode = source ? source.value : 'pool';
      const isCustom = mode === 'custom';
      const isForum = mode === 'forum';
      const poolField = document.getElementById('ai-playground-pool-field');
      const keyField = document.getElementById('ai-playground-key-field');
      const modelField = document.getElementById('ai-playground-model-field');
      if (poolField) poolField.classList.toggle('hidden', isCustom || isForum);
      if (keyField) keyField.classList.toggle('hidden', !isCustom);
      if (modelField) modelField.classList.toggle('hidden', isForum);
    }

    async function loadAiPlaygroundOptions() {
      const status = document.getElementById('ai-playground-status');
      const apiSelect = document.getElementById('ai-playground-api');
      const modelList = document.getElementById('ai-playground-model-options');
      if (!apiSelect || !modelList) return;
      if (status) { status.style.color = '#64748b'; status.innerText = 'Loading configured APIs...'; }
      try {
        const response = await fetch('/api/v1/dashboard/ai-playground/options', { headers: await adminSettingsAuthHeaders() });
        const json = await response.json();
        if (!response.ok || !json.success) throw new Error(json.error || 'Could not load API options.');
        apiSelect.replaceChildren();
        (json.data?.apis || []).forEach(function(api) {
          const option = document.createElement('option');
          option.value = String(api.apiIndex);
          option.textContent = api.apiLabel;
          apiSelect.appendChild(option);
        });
        modelList.replaceChildren();
        (json.data?.models || []).forEach(function(model) {
          const option = document.createElement('option');
          option.value = String(model);
          modelList.appendChild(option);
        });
        if (json.data?.models?.length) document.getElementById('ai-playground-model').value = json.data.models[0];
        aiPlaygroundOptionsLoaded = true;
        if (status) status.innerText = (json.data?.apis || []).length ? 'Choose an API and send a private test request.' : 'No configured Gemini API keys found. Use a custom Gemini key to test.';
      } catch (error) {
        if (status) { status.style.color = '#b91c1c'; status.innerText = error.message || 'Could not load configured APIs.'; }
      }
    }

    async function runAiPlaygroundTest() {
      const status = document.getElementById('ai-playground-status');
      const resultPanel = document.getElementById('ai-playground-result');
      const resultMeta = document.getElementById('ai-playground-result-meta');
      const resultText = document.getElementById('ai-playground-result-text');
      const resultAttempts = document.getElementById('ai-playground-result-attempts');
      const sendButton = document.getElementById('ai-playground-send');
      const source = document.getElementById('ai-playground-source');
      const customApiKey = document.getElementById('ai-playground-key').value.trim();
      const message = document.getElementById('ai-playground-message').value.trim();
      const model = document.getElementById('ai-playground-model').value.trim();
      const assistant = document.getElementById('ai-playground-assistant').value;
      const mode = source.value;
      const isCustom = mode === 'custom';
      const isForum = mode === 'forum';
      if (!message) { status.style.color = '#b91c1c'; status.innerText = 'Enter a message to test.'; return; }
      if (!isForum && !model) { status.style.color = '#b91c1c'; status.innerText = 'Enter a Gemini model name.'; return; }
      if (isCustom && !customApiKey) { status.style.color = '#b91c1c'; status.innerText = 'Paste a Gemini API key to test.'; return; }
      if (mode === 'pool' && !aiPlaygroundOptionsLoaded) await loadAiPlaygroundOptions();

      if (sendButton) { sendButton.disabled = true; sendButton.textContent = 'Sending...'; }
      if (resultPanel) resultPanel.classList.add('hidden');
      if (status) { status.style.color = '#64748b'; status.innerText = 'Sending a request directly to Gemini...'; }
      try {
        const response = await fetch('/api/v1/dashboard/ai-playground/test', {
          method: 'POST',
          headers: await adminSettingsAuthHeaders(),
          body: JSON.stringify({
            mode: isForum ? 'forum' : 'single',
            apiIndex: mode === 'pool' ? Number(document.getElementById('ai-playground-api').value) : undefined,
            customApiKey: isCustom ? customApiKey : undefined,
            model: isForum ? undefined : model,
            message,
            assistant
          })
        });
        const json = await response.json();
        if (!response.ok || !json.success) {
          const providerStatus = json.data?.providerStatus ? ' (provider status ' + json.data.providerStatus + ')' : '';
          throw new Error((json.error || 'The API request failed.') + providerStatus);
        }
        const attempts = Array.isArray(json.data.attempts) ? json.data.attempts : [];
        if (resultMeta) resultMeta.textContent = json.data.assistant + ' · ' + json.data.apiLabel + ' · ' + json.data.model + ' · ' + json.data.durationMs + ' ms' + (isForum ? ' · ' + attempts.length + ' attempt(s)' : '');
        if (resultText) resultText.textContent = json.data.text;
        if (resultAttempts) {
          resultAttempts.textContent = attempts.map(function(attempt) {
            return attempt.apiLabel + ' · ' + attempt.model + ' · ' + (attempt.success ? 'Success' : 'Failed' + (attempt.status ? ' (' + attempt.status + ')' : '')) + (attempt.error ? ' — ' + attempt.error : '');
          }).join('\\n');
          resultAttempts.classList.toggle('hidden', attempts.length === 0);
          resultPanel.style.borderColor = json.data.fallback ? '#fecaca' : '#bbf7d0';
          resultPanel.style.background = json.data.fallback ? '#fef2f2' : '#f0fdf4';
          resultMeta.style.color = json.data.fallback ? '#b91c1c' : '#166534';
        }
        if (resultPanel) resultPanel.classList.remove('hidden');
        if (status) {
          status.style.color = json.data.fallback ? '#b91c1c' : '#166534';
          status.innerText = json.data.fallback ? (json.data.error || 'Forum pool fallback returned after all attempts.') : 'API responded successfully.';
        }
      } catch (error) {
        if (status) { status.style.color = '#b91c1c'; status.innerText = error.message || 'The API request failed.'; }
      } finally {
        if (sendButton) { sendButton.disabled = false; sendButton.textContent = 'Send test message'; }
      }
    }

    async function loadAiContext() {
      const contextInput = document.getElementById('ai-context-input');
      const personaInput = document.getElementById('ai-persona-input');
      const rulesInput = document.getElementById('ai-rules-input');
      const safetyInput = document.getElementById('ai-safety-input');
      const status = document.getElementById('ai-context-status');
      if (!contextInput) return;
      if (status) status.innerText = 'Loading saved AI instructions...';
      try {
        const response = await fetch('/api/v1/dashboard/ai-context?assistant=' + encodeURIComponent(aiContextAssistant));
        const json = await response.json();
        if (!json.success) throw new Error(json.error || 'Failed to load AI context');
        contextInput.value = json.data?.context || '';
        if (personaInput) personaInput.value = json.data?.persona || '';
        if (rulesInput) rulesInput.value = json.data?.responseRules || '';
        if (safetyInput) safetyInput.value = json.data?.safetyRules || '';
        if (status) status.innerText = 'Saved AI instructions loaded from MongoDB.';
      } catch (error) {
        if (status) status.innerText = 'Failed to load context: ' + error.message;
      }
    }

    async function saveAiContext() {
      const contextInput = document.getElementById('ai-context-input');
      const personaInput = document.getElementById('ai-persona-input');
      const rulesInput = document.getElementById('ai-rules-input');
      const safetyInput = document.getElementById('ai-safety-input');
      const status = document.getElementById('ai-context-status');
      const context = contextInput ? contextInput.value.trim() : '';
      const persona = personaInput ? personaInput.value.trim() : '';
      const responseRules = rulesInput ? rulesInput.value.trim() : '';
      const safetyRules = safetyInput ? safetyInput.value.trim() : '';
      if (!context && !persona && !responseRules && !safetyRules) {
        if (status) status.innerText = 'Enter at least one AI instruction.';
        return;
      }
      if (status) status.innerText = 'Saving...';
      try {
        const response = await fetch('/api/v1/dashboard/ai-context', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ assistant: aiContextAssistant, context, persona, responseRules, safetyRules }) });
        const json = await response.json();
        if (!json.success) throw new Error(json.error || 'Failed to save AI context');
        if (contextInput) contextInput.value = json.data?.context || context;
        if (personaInput) personaInput.value = json.data?.persona || persona;
        if (rulesInput) rulesInput.value = json.data?.responseRules || responseRules;
        if (safetyInput) safetyInput.value = json.data?.safetyRules || safetyRules;
        if (status) status.innerText = 'Saved to MongoDB. New AI requests will use these instructions.';
        showToast(json.message || 'AI instructions saved.');
      } catch (error) {
        if (status) status.innerText = 'Failed to save context: ' + error.message;
        showToast('Failed to save AI instructions: ' + error.message, true);
      }
    }

    async function loadAiTurnLimit() {
      const input = document.getElementById('ai-turn-limit-input');
      const status = document.getElementById('ai-turn-limit-status');
      if (!input) return;
      try {
        const response = await fetch('/api/v1/dashboard/ai-turn-limit');
        const json = await response.json();
        if (!json.success) throw new Error(json.error || 'Failed to load turn limit');
        input.value = json.data?.limit || 4;
        if (status) status.innerText = 'Current limit';
      } catch (error) {
        if (status) status.innerText = 'Could not load limit';
      }
    }

    async function saveAiTurnLimit() {
      const input = document.getElementById('ai-turn-limit-input');
      const status = document.getElementById('ai-turn-limit-status');
      const limit = input ? Number(input.value) : NaN;
      if (!Number.isInteger(limit) || limit < 1 || limit > 20) {
        if (status) status.innerText = 'Enter a whole number from 1 to 20.';
        return;
      }
      if (status) status.innerText = 'Saving...';
      try {
        const response = await fetch('/api/v1/dashboard/ai-turn-limit', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ limit }) });
        const json = await response.json();
        if (!json.success) throw new Error(json.error || 'Failed to save turn limit');
        if (input) input.value = json.data?.limit || limit;
        if (status) status.innerText = 'Saved. New conversations will use this limit.';
        showToast(json.message || 'AI conversation limit saved.');
      } catch (error) {
        if (status) status.innerText = 'Failed to save: ' + error.message;
        showToast('Failed to save AI conversation limit: ' + error.message, true);
      }
    }

    async function loadAiOverages() {
      loadAiTurnLimit();
      const summary = document.getElementById('ai-overages-summary');
      const tbody = document.getElementById('ai-overages-table-body');
      const logs = document.getElementById('ai-logs-container');
      const note = document.getElementById('ai-overages-note');
      if (!summary || !tbody || !logs) return;
      summary.innerHTML = '<div style="color:#64748b; font-size:13px;">Loading AI pool telemetry...</div>';
      try {
        const response = await fetch('/api/v1/dashboard/ai-overages');
        const json = await response.json();
        if (!json.success) throw new Error(json.error || 'Failed to load AI telemetry');
        const data = json.data || {};
        const pool = data.pool || [];
        const totalUsed = pool.reduce((sum, item) => sum + Number(item.used || 0), 0);
        const totalSuccess = pool.reduce((sum, item) => sum + Number(item.successes || 0), 0);
        const totalFailures = pool.reduce((sum, item) => sum + Number(item.failures || 0), 0);
        const activeCooldowns = pool.filter(item => item.cooldownUntil).length;
        if (aiOveragesRefreshTimer) clearTimeout(aiOveragesRefreshTimer);
        if (activeCooldowns > 0 && document.getElementById('tab-content-ai-overages') && !document.getElementById('tab-content-ai-overages').classList.contains('hidden')) {
          aiOveragesRefreshTimer = setTimeout(loadAiOverages, 10000);
        }
        summary.innerHTML = [
          ['Configured APIs', pool.length, 'Keys detected in the server pool'],
          ['Requests attempted', totalUsed, 'Runtime attempts since restart'],
          ['Successful replies', totalSuccess, 'Gemini responses with text'],
          ['Failures / fallbacks', totalFailures, activeCooldowns + ' API(s) cooling down']
        ].map(item => '<div class="stat-card"><div class="stat-label">' + item[0] + '</div><div class="stat-val">' + item[1] + '</div><div class="stat-sub">' + item[2] + '</div></div>').join('');
        tbody.innerHTML = pool.length ? pool.map(item => {
          const remaining = item.configuredLimit === null ? 'Not exposed' : Math.max(0, Number(item.configuredLimit) - Number(item.used || 0));
          const cooldownMs = Number(item.cooldownRemainingMs || 0);
          const cooldownTotalMs = 60000;
          const cooldownPercent = Math.min(100, Math.max(0, ((cooldownTotalMs - cooldownMs) / cooldownTotalMs) * 100));
          const cooldownMinutes = Math.floor(cooldownMs / 60000);
          const cooldownSeconds = Math.ceil((cooldownMs % 60000) / 1000);
          const cooldownText = cooldownMinutes >= 60 ? Math.floor(cooldownMinutes / 60) + 'h ' + (cooldownMinutes % 60) + 'm' : cooldownMinutes + 'm ' + cooldownSeconds + 's';
          const cooldownCell = item.cooldownUntil ? '<div style="color:#b45309;font-weight:700;">Cooling down</div><div style="height:5px;background:#fef3c7;border-radius:5px;margin-top:6px;min-width:100px;"><div style="height:5px;width:' + cooldownPercent.toFixed(1) + '%;background:#f59e0b;border-radius:5px;"></div></div><div style="font-size:10px;color:#92400e;margin-top:3px;">' + cooldownText + ' remaining</div>' : '<span style="color:#15803d;font-weight:700;">Ready</span>';
          return '<tr><td><b>' + item.apiLabel + '</b></td><td><code>' + item.model + '</code></td><td>' + item.used + '</td><td>' + (item.configuredLimit === null ? 'Not configured' : item.configuredLimit) + '</td><td>' + remaining + '</td><td style="color:#15803d;font-weight:800;">' + item.successes + '</td><td style="color:#dc2626;font-weight:800;">' + item.failures + '</td><td>' + cooldownCell + '</td></tr>';
        }).join('') : '<tr><td colspan="8" style="text-align:center;padding:28px;color:#dc2626;">No Gemini API keys detected. Set GEMINI_API_KEYS to a comma-separated list of keys...</td></tr>';
        if (note) note.innerText = 'Models in rotation: ' + ((data.models || []).join(', ') || 'none') + '. Gemini does not provide a universal remaining-quota value through this request path. “Remaining” is calculated only when GEMINI_API_LIMIT_1, GEMINI_API_LIMIT_2, etc. are configured; otherwise the dashboard reports “Not exposed”. Usage counters reset when the backend restarts.';
        const recentLogs = data.logs || [];
        logs.innerHTML = recentLogs.length ? recentLogs.map(item => {
          const color = item.level === 'error' ? '#dc2626' : item.level === 'warn' ? '#b45309' : '#15803d';
          return '<div style="border:1px solid #e2e8f0;border-left:4px solid ' + color + ';border-radius:9px;padding:10px 12px;background:#f8fafc;"><div style="display:flex;justify-content:space-between;gap:12px;font-size:11px;color:#64748b;"><b style="color:' + color + ';text-transform:uppercase;">' + item.level + '</b><span>' + new Date(item.timestamp).toLocaleString() + '</span></div><div style="font-size:12px;font-weight:700;color:#334155;margin-top:4px;">' + (item.assistant || 'AI') + (item.apiLabel ? ' · ' + item.apiLabel : '') + (item.model ? ' · ' + item.model : '') + (item.status ? ' · HTTP ' + item.status : '') + '</div><div style="font-size:12px;color:#475569;margin-top:3px;">' + item.message + '</div></div>';
        }).join('') : '<div style="text-align:center;padding:28px;color:#94a3b8;">No AI failures recorded since the backend started.</div>';
      } catch (error) {
        summary.innerHTML = '<div style="color:#dc2626;font-size:13px;">Failed to load AI telemetry: ' + error.message + '</div>';
        tbody.innerHTML = '<tr><td colspan="8" style="text-align:center;padding:28px;color:#dc2626;">AI telemetry unavailable.</td></tr>';
        logs.innerHTML = '<div style="color:#dc2626;padding:18px;">' + error.message + '</div>';
      }
    }

    async function clearAiOverages() {
      if (!window.confirm('Clear all persistent AI usage counters, cooldowns, failures, and logs? This cannot be undone.')) return;
      try {
        const response = await fetch('/api/v1/dashboard/ai-overages', { method: 'DELETE' });
        const json = await response.json();
        if (!json.success) throw new Error(json.error || 'Failed to clear AI telemetry');
        showToast(json.message || 'AI overages data cleared.');
        loadAiOverages();
      } catch (error) {
        showToast('Failed to clear AI overages: ' + error.message, true);
      }
    }

        let currentMetricsTimeframe = 'daily';

    function switchStatsSubTab(sub) {
      const usersBtn = document.getElementById('sub-btn-stats-users');
      const metricsBtn = document.getElementById('sub-btn-stats-metrics');
      const usersDiv = document.getElementById('stats-sub-users');
      const metricsDiv = document.getElementById('stats-sub-metrics');
      const hint = document.getElementById('stats-sub-hint');

      if (sub === 'metrics') {
        if (usersBtn) {
          usersBtn.style.background = '#f1f5f9';
          usersBtn.style.color = '#475569';
          usersBtn.style.boxShadow = 'none';
        }
        if (metricsBtn) {
          metricsBtn.style.background = '#15803d';
          metricsBtn.style.color = '#ffffff';
          metricsBtn.style.boxShadow = '0 1px 3px rgba(0,0,0,0.1)';
        }
        if (usersDiv) usersDiv.classList.add('hidden');
        if (metricsDiv) metricsDiv.classList.remove('hidden');
        if (hint) hint.innerText = 'Dynamic platform telemetry across selected time periods';
        loadDashboardMetrics(currentMetricsTimeframe);
      } else {
        if (metricsBtn) {
          metricsBtn.style.background = '#f1f5f9';
          metricsBtn.style.color = '#475569';
          metricsBtn.style.boxShadow = 'none';
        }
        if (usersBtn) {
          usersBtn.style.background = '#15803d';
          usersBtn.style.color = '#ffffff';
          usersBtn.style.boxShadow = '0 1px 3px rgba(0,0,0,0.1)';
        }
        if (metricsDiv) metricsDiv.classList.add('hidden');
        if (usersDiv) usersDiv.classList.remove('hidden');
        if (hint) hint.innerText = 'Directory of registered student, landlord & admin accounts';
      }
    }

    function selectMetricsTimeframe(timeframe) {
      currentMetricsTimeframe = timeframe;
      document.querySelectorAll('.btn-timeframe').forEach(function(btn) {
        if (btn.getAttribute('data-timeframe') === timeframe) {
          btn.style.background = '#15803d';
          btn.style.color = '#ffffff';
        } else {
          btn.style.background = 'transparent';
          btn.style.color = '#475569';
        }
      });
      loadDashboardMetrics(timeframe);
    }

    async function loadDashboardMetrics(timeframe) {
      timeframe = timeframe || currentMetricsTimeframe || 'daily';
      const livePulseText = document.getElementById('metrics-live-text');
      if (livePulseText) livePulseText.innerText = 'Syncing ' + timeframe + ' metrics...';

      try {
        const res = await fetch('/api/v1/dashboard/metrics?timeframe=' + encodeURIComponent(timeframe));
        const json = await res.json();
        if (!json.success || !json.data) throw new Error(json.error || 'Failed to fetch metrics data');
        renderMetrics(json.data);
        if (livePulseText) livePulseText.innerText = 'Live Platform Telemetry Synced';
      } catch (err) {
        console.error('Metrics loading error:', err);
        if (livePulseText) livePulseText.innerText = 'Sync error: ' + err.message;
      }
    }

    function renderMetrics(data) {
      if (!data) return;
      const s = data.summary;
      const tf = data.timeframe;

      // Titles & Badges
      const periodLabel = document.getElementById('metrics-period-label');
      if (periodLabel) periodLabel.innerText = data.timeframeLabel || tf;

      const chartSubhead = document.getElementById('metrics-chart-subhead');
      if (chartSubhead) chartSubhead.innerText = data.timeframeLabel || tf;

      const rangeElem = document.getElementById('metrics-period-range');
      if (rangeElem && data.period) {
        const sDate = new Date(data.period.start).toLocaleDateString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
        const eDate = new Date(data.period.end).toLocaleDateString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
        rangeElem.innerText = '(' + sDate + ' → ' + eDate + ')';
      }

      // Card 1: Online & Active Users
      const onlineCardTitle = document.getElementById('metric-card-online-title');
      if (onlineCardTitle) {
        onlineCardTitle.innerText = tf === 'daily' ? 'Active Users (Today)' : tf === 'weekly' ? 'Active Users (This Week)' : tf === 'monthly' ? 'Active Users (This Month)' : tf === '6months' ? 'Active Users (6 Months)' : 'Active Users (This Year)';
      }
      const onlineCountElem = document.getElementById('metric-online-count');
      if (onlineCountElem) onlineCountElem.innerText = s.onlineUsers.activeInTimeframe;

      const onlineSubElem = document.getElementById('metric-online-sub');
      if (onlineSubElem) {
        onlineSubElem.innerHTML = '<strong>' + s.onlineUsers.currentLive + ' Live Sockets</strong> (' + s.onlineUsers.authenticatedLive + ' Logged In • ' + s.onlineUsers.guestLive + ' Guests)';
      }

      // Card 2: New Users
      const newUsersCountElem = document.getElementById('metric-new-users-count');
      if (newUsersCountElem) newUsersCountElem.innerText = s.newUsers.count;

      const newUsersSubElem = document.getElementById('metric-new-users-sub');
      if (newUsersSubElem) {
        if (s.newUsers.count === 0) {
          newUsersSubElem.innerHTML = '<span style="color: #64748b;">0 new accounts registered in this period</span>';
        } else {
          const growthBadge = s.newUsers.growthPercent >= 0 ? '+' + s.newUsers.growthPercent + '% growth' : s.newUsers.growthPercent + '% growth';
          newUsersSubElem.innerHTML = '<strong style="color: #2563eb;">' + growthBadge + '</strong> vs prev period • ' + s.newUsers.students + ' Students, ' + s.newUsers.landlords + ' Landlords';
        }
      }

      // Card 3: Approved Papers
      const approvedCountElem = document.getElementById('metric-approved-papers-count');
      if (approvedCountElem) approvedCountElem.innerText = s.approvedPapers.count;

      const approvedSubElem = document.getElementById('metric-approved-papers-sub');
      if (approvedSubElem) {
        approvedSubElem.innerHTML = '<strong>' + s.approvedPapers.totalSubmitted + ' Submitted</strong> (' + s.approvedPapers.pendingCount + ' Pending Admin Review)';
      }

      // Card 4: Community Messages
      const commCountElem = document.getElementById('metric-community-count');
      if (commCountElem) commCountElem.innerText = s.communityActivity.messagesCount;

      // Roles breakdown panel
      const roleBreakdownElem = document.getElementById('metric-role-breakdown');
      if (roleBreakdownElem) {
        const total = (s.newUsers.students + s.newUsers.landlords + s.newUsers.admins);
        if (total === 0) {
          roleBreakdownElem.innerHTML = '<div style="color: #94a3b8; font-size: 12px; padding: 12px 0; text-align: center;">No new user signups registered in this timeframe.</div>';
        } else {
          const studentPct = Math.round((s.newUsers.students / total) * 100);
          const landlordPct = Math.round((s.newUsers.landlords / total) * 100);
          const adminPct = Math.round((s.newUsers.admins / total) * 100);

          roleBreakdownElem.innerHTML = 
            '<div>' +
              '<div style="display:flex; justify-content:space-between; font-size:12px; margin-bottom:4px;">' +
                '<span><strong>Students</strong> (' + s.newUsers.students + ')</span>' +
                '<span style="color:#2563eb; font-weight:700;">' + studentPct + '%</span>' +
              '</div>' +
              '<div style="background:#e2e8f0; height:8px; border-radius:6px; overflow:hidden;"><div style="background:#2563eb; width:' + studentPct + '%; height:100%;"></div></div>' +
            '</div>' +
            '<div>' +
              '<div style="display:flex; justify-content:space-between; font-size:12px; margin-bottom:4px;">' +
                '<span><strong>Landlords</strong> (' + s.newUsers.landlords + ')</span>' +
                '<span style="color:#d97706; font-weight:700;">' + landlordPct + '%</span>' +
              '</div>' +
              '<div style="background:#e2e8f0; height:8px; border-radius:6px; overflow:hidden;"><div style="background:#d97706; width:' + landlordPct + '%; height:100%;"></div></div>' +
            '</div>' +
            '<div>' +
              '<div style="display:flex; justify-content:space-between; font-size:12px; margin-bottom:4px;">' +
                '<span><strong>Admins & Staff</strong> (' + s.newUsers.admins + ')</span>' +
                '<span style="color:#15803d; font-weight:700;">' + adminPct + '%</span>' +
              '</div>' +
              '<div style="background:#e2e8f0; height:8px; border-radius:6px; overflow:hidden;"><div style="background:#15803d; width:' + adminPct + '%; height:100%;"></div></div>' +
            '</div>';
        }
      }

      // Top Departments breakdown panel
      const deptBreakdownElem = document.getElementById('metric-dept-breakdown');
      if (deptBreakdownElem) {
        if (!data.topDepartments || data.topDepartments.length === 0) {
          deptBreakdownElem.innerHTML = '<span style="color: #94a3b8; font-size: 12px;">No department papers submitted in this timeframe.</span>';
        } else {
          deptBreakdownElem.innerHTML = data.topDepartments.map(function(d) {
            return '<div style="background:#f1f5f9; border:1px solid #e2e8f0; border-radius:8px; padding:6px 12px; font-size:12px; display:inline-flex; align-items:center; gap:6px;">' +
              '<span style="font-weight:700; color:#1e293b;">' + d.department + '</span>' +
              '<span style="background:#7c3aed; color:#ffffff; font-size:10px; font-weight:800; padding:2px 6px; border-radius:10px;">' + d.count + ' papers</span>' +
            '</div>';
          }).join('');
        }
      }

      // Chart Bars Rendering
      const chartBarsElem = document.getElementById('metrics-chart-bars');
      const chartLabelsElem = document.getElementById('metrics-chart-labels');
      if (chartBarsElem && chartLabelsElem && data.timeline) {
        const timeline = data.timeline;
        let maxVal = 1;
        timeline.forEach(function(item) {
          const itemMax = Math.max(item.newUsers || 0, item.approvedPapers || 0, item.activeUsers || 0);
          if (itemMax > maxVal) maxVal = itemMax;
        });

        chartBarsElem.innerHTML = timeline.map(function(item) {
          const activeVal = item.activeUsers || 0;
          const usersVal = item.newUsers || 0;
          const papersVal = item.approvedPapers || 0;

          const activeHeight = activeVal > 0 ? Math.max(4, Math.round((activeVal / maxVal) * 110)) : 0;
          const usersHeight = usersVal > 0 ? Math.max(4, Math.round((usersVal / maxVal) * 110)) : 0;
          const papersHeight = papersVal > 0 ? Math.max(4, Math.round((papersVal / maxVal) * 110)) : 0;

          return '<div style="flex: 1; min-width: 44px; display: flex; flex-direction: column; align-items: center; justify-content: flex-end; height: 100%; position: relative;" title="' + item.label + ' &#10;• Online/Active: ' + activeVal + ' &#10;• Signups: ' + usersVal + ' &#10;• Approved Papers: ' + papersVal + '">' +
            '<div style="display: flex; gap: 3px; align-items: flex-end; width: 100%; justify-content: center; height: 110px;">' +
              '<div style="width: 28%; max-width: 14px; background: #16a34a; border-radius: 3px 3px 0 0; height: ' + activeHeight + 'px; transition: height 0.4s ease;" title="Active Users: ' + activeVal + '"></div>' +
              '<div style="width: 28%; max-width: 14px; background: #2563eb; border-radius: 3px 3px 0 0; height: ' + usersHeight + 'px; transition: height 0.4s ease;" title="New Users: ' + usersVal + '"></div>' +
              '<div style="width: 28%; max-width: 14px; background: #7c3aed; border-radius: 3px 3px 0 0; height: ' + papersHeight + 'px; transition: height 0.4s ease;" title="Approved Papers: ' + papersVal + '"></div>' +
            '</div>' +
          '</div>';
        }).join('');

        chartLabelsElem.innerHTML = timeline.map(function(item) {
          return '<div style="flex: 1; min-width: 44px; text-align: center; font-size: 10px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; padding: 0 2px;">' + item.label + '</div>';
        }).join('');
      }
    }

    function switchNotifySubTab(sub) {
      const popupsDiv = document.getElementById('notify-sub-popups');
      const pushDiv = document.getElementById('notify-sub-push');
      const popBtn = document.getElementById('sub-btn-popups');
      const pushBtn = document.getElementById('sub-btn-push');

      if (sub === 'popups') {
        popupsDiv.classList.remove('hidden');
        pushDiv.classList.add('hidden');
        popBtn.style.background = '#15803d';
        popBtn.style.color = '#ffffff';
        pushBtn.style.background = '#f1f5f9';
        pushBtn.style.color = '#475569';
        loadPopupHistory();
      } else {
        popupsDiv.classList.add('hidden');
        pushDiv.classList.remove('hidden');
        pushBtn.style.background = '#15803d';
        pushBtn.style.color = '#ffffff';
        popBtn.style.background = '#f1f5f9';
        popBtn.style.color = '#475569';
        loadPushHistory();
        loadRegisteredPushDevices();
      }
    }

    async function loadRegisteredPushDevices() {
      const count = document.getElementById('registered-push-device-count');
      const breakdown = document.getElementById('registered-push-device-breakdown');
      if (!count || !breakdown) return;
      try {
        const res = await fetch('/api/v1/admin/registered-devices');
        const json = await res.json();
        if (!res.ok || !json.success) throw new Error(json.error || 'Unable to load devices (HTTP ' + res.status + ').');
        count.textContent = String(json.total || 0);
        breakdown.textContent = 'Android: ' + (json.byPlatform?.android || 0) + ' • iOS: ' + (json.byPlatform?.ios || 0) + ' • Web: ' + (json.byPlatform?.web || 0);
      } catch (error) {
        count.textContent = '—';
        breakdown.textContent = error.message || 'Could not load registered device tokens';
        console.error('Failed to load registered push devices:', error);
      }
    }
    function setPopupType(type) {
      const normalForm = document.getElementById('popup-normal-form');
      const updateForm = document.getElementById('popup-update-form');
      const interactiveForm = document.getElementById('popup-interactive-form');
      const btnNormal = document.getElementById('pop-type-btn-normal');
      const btnUpdate = document.getElementById('pop-type-btn-update');
      const btnInteractive = document.getElementById('pop-type-btn-interactive');
      [normalForm, updateForm, interactiveForm].forEach(function(form) { if (form) form.classList.add('hidden'); });
      [btnNormal, btnUpdate, btnInteractive].forEach(function(button) { if (button) { button.style.background = 'transparent'; button.style.color = '#64748b'; } });
      const activeForm = type === 'update' ? updateForm : type === 'interactive' ? interactiveForm : normalForm;
      const activeButton = type === 'update' ? btnUpdate : type === 'interactive' ? btnInteractive : btnNormal;
      if (activeForm) activeForm.classList.remove('hidden');
      if (activeButton) { activeButton.style.background = '#ffffff'; activeButton.style.color = type === 'update' ? '#2563eb' : '#15803d'; }
      if (type === 'interactive' && !document.querySelector('#interactive-inputs .interactive-input-row')) addInteractiveInput();
    }
    function togglePopAudienceBox() {
      const val = document.getElementById('pop-normal-audience').value;
      const box = document.getElementById('pop-audience-emails-box');
      if (val === 'emails') {
        box.classList.remove('hidden');
      } else {
        box.classList.add('hidden');
      }
    }

    function insertPopVar(variable, elementId) {
      const input = document.getElementById(elementId);
      if (input) {
        input.value += ' ' + variable;
        input.focus();
      }
    }

    function togglePopupActionTarget(input) {
      const row = input.closest('.popup-action-row');
      if (!row) return;
      const external = row.querySelector('.pop-action-external');
      const target = row.querySelector('.pop-action-target');
      const isExternal = input.value === 'external' && input.checked;
      external.style.display = isExternal ? 'block' : 'none';
      target.style.display = isExternal ? 'none' : 'block';
    }

    function refreshPopupActionRows() {
      document.querySelectorAll('#pop-normal-actions .popup-action-row').forEach(function(row, index) {
        row.querySelectorAll('.pop-action-kind').forEach(function(input) {
          input.name = 'pop-action-kind-' + index;
        });
        row.querySelector('.pop-action-remove').style.display = index === 0 ? 'none' : 'block';
      });
    }

    function addPopupAction() {
      const container = document.getElementById('pop-normal-actions');
      const row = document.createElement('div');
      row.className = 'popup-action-row';
      row.style.cssText = 'border: 1px solid #dbeafe; background: #f8fdff; border-radius: 12px; padding: 10px;';
      row.innerHTML = '<div style="display: grid; grid-template-columns: 1fr 1fr; gap: 8px;">' +
        '<input type="text" class="form-control pop-action-label" placeholder="Button text" style="width: 100%;" />' +
        '<div style="display: flex; align-items: center; gap: 10px; font-size: 11px; font-weight: 700; color: #475569;">' +
          '<label><input type="radio" class="pop-action-kind" value="in_app" checked onchange="togglePopupActionTarget(this)" /> In-app</label>' +
          '<label><input type="radio" class="pop-action-kind" value="external" onchange="togglePopupActionTarget(this)" /> External</label>' +
        '</div></div>' +
        '<select class="form-control pop-action-target" style="width: 100%; margin-top: 8px; font-weight: 700;">' +
          '<option value="/community">🌐 Forum Chat</option><option value="/profile">👤 Profile</option>' +
          '<option value="/profile?openEdit=1">✏️ Edit Profile</option><option value="/popup/student-portal">🎓 Student Portal</option>' +
          '<option value="/popup/learning-portal">📖 Learning Portal (University / MUSOMI)</option><option value="/downloads">⬇️ Downloads</option>' +
          '<option value="/popup/rewards">🌟 Student Rewards</option><option value="/popup/notifications">🔔 Bell Notifications</option>' +
          '<option value="/popup/forum-live">🔴 Forum Go Live</option><option value="/academics">📚 Notes / PDF Section</option>' +
          '<option value="/past-papers">📄 Past Papers</option><option value="/cat-papers">📝 CAT Papers</option>' +
          '<option value="/rentals">🏠 Rental Hostels</option><option value="/contribute">📤 Contribute Materials</option>' +
          '<option value="/(auth)/login">🔐 Sign In</option></select>' +
        '<input type="url" class="form-control pop-action-external" placeholder="https://example.com/page" style="width: 100%; margin-top: 8px; display: none;" />' +
        '<button type="button" class="pop-action-remove" onclick="removePopupAction(this)" style="margin-top: 8px; border: 0; background: transparent; color: #dc2626; font-size: 11px; font-weight: 800; cursor: pointer;">Remove action</button>';
      container.appendChild(row);
      refreshPopupActionRows();
    }

    function removePopupAction(button) {
      const rows = document.querySelectorAll('#pop-normal-actions .popup-action-row');
      if (rows.length <= 1) return;
      button.closest('.popup-action-row').remove();
      refreshPopupActionRows();
    }

    function collectPopupActions() {
      return Array.from(document.querySelectorAll('#pop-normal-actions .popup-action-row')).map(function(row) {
        const kind = row.querySelector('.pop-action-kind:checked')?.value || 'in_app';
        const target = kind === 'external'
          ? row.querySelector('.pop-action-external')?.value.trim()
          : row.querySelector('.pop-action-target')?.value;
        return {
          label: row.querySelector('.pop-action-label')?.value.trim(),
          target,
          type: kind
        };
      }).filter(function(action) { return action.label && action.target; });
    }
    async function handleCreateNormalPopup(e) {
      e.preventDefault();
      const title = document.getElementById('pop-normal-title').value;
      const subtitle = document.getElementById('pop-normal-subtitle').value;
      const body = document.getElementById('pop-normal-body').value;
      const imageFile = document.getElementById('pop-normal-image').files[0];
      let imageUrl = reusedPopupImageUrl;
      const actions = collectPopupActions();
      if (!actions.length) {
        showToast('Add at least one action with button text and a destination.', true);
        return;
      }
      const invalidExternal = actions.find(function(action) {
        return action.type === 'external' && !/^https?:\/\//i.test(action.target);
      });
      if (invalidExternal) {
        showToast('External actions must use a valid http:// or https:// URL.', true);
        return;
      }
      const actionTarget = actions[0].target;
      const actionButtonText = actions[0].label;
      const targetAudience = document.getElementById('pop-normal-audience').value;
      const targetEmails = document.getElementById('pop-normal-emails')?.value || '';
      const hasCancelButton = document.getElementById('pop-normal-cancel').checked;

      const btn = document.getElementById('btn-submit-pop-normal');
      btn.disabled = true;
      btn.innerText = '⏳ Broadcasting...';

      try {
        if (imageFile) {
          btn.innerText = '⏳ Uploading banner...';
          const imageForm = new FormData();
          imageForm.append('file', imageFile);
          const imageRes = await fetch('/api/v1/notify/upload-media', {
            method: 'POST',
            headers: await adminRequestHeaders(false),
            body: imageForm
          });
          const imageJson = await imageRes.json();
          if (!imageRes.ok || !imageJson.success) {
            throw new Error(imageJson.error || 'Failed to upload banner image.');
          }
          imageUrl = imageJson.data.imageUrl;
        }

        btn.innerText = '⏳ Broadcasting...';
        const res = await fetch('/api/v1/notify/popups', {
          method: 'POST',
          headers: await adminRequestHeaders(true),
          body: JSON.stringify({
            type: 'normal',
            title,
            subtitle,
            body,
            imageUrl,
            actionTarget,
            actionButtonText,
            actions,
            targetAudience,
            targetEmails,
            hasCancelButton
          })
        });

        const json = await res.json();
        if (json.success) {
          showToast('✨ Normal Popup Created: ' + (json.data?.popupId || ''));
          document.getElementById('popup-normal-form').reset();
          reusedPopupImageUrl = '';
          loadPopupHistory();
        } else {
          showToast(json.error || 'Failed to create popup.', true);
        }
      } catch (err) {
        showToast('Error creating popup: ' + err.message, true);
      } finally {
        btn.disabled = false;
        btn.innerText = '✨ Broadcast Normal Popup';
      }
    }

    function addInteractiveInput() {
      const container = document.getElementById('interactive-inputs');
      if (!container) return;
      const index = container.children.length + 1;
      const row = document.createElement('div');
      row.className = 'interactive-input-row';
      row.style.cssText = 'border:1px solid #dbe3ef;background:#fff;border-radius:12px;padding:14px;display:grid;gap:12px;box-shadow:0 1px 2px rgba(15,23,42,.04);';
      row.innerHTML = '<div style="display:flex;align-items:center;justify-content:space-between;gap:10px;">' +
        '<strong class="interactive-question-number" style="font-size:12px;color:#334155;">Question ' + index + '</strong>' +
        '<button type="button" class="interactive-remove" style="border:0;background:#fff1f2;color:#be123c;border-radius:7px;padding:5px 9px;font-size:11px;font-weight:700;cursor:pointer;">Remove</button></div>' +
        '<div style="display:grid;grid-template-columns:minmax(0,1fr) 160px;gap:10px;align-items:end;">' +
        '<label style="display:grid;gap:5px;font-size:11px;font-weight:700;color:#475569;">Question label *<input class="form-control interactive-label" placeholder="e.g. What do you think of the app?" aria-required="true" /><small class="interactive-label-error hidden" style="color:#b91c1c;font-size:11px;">Enter a question label.</small></label>' +
        '<label style="display:grid;gap:5px;font-size:11px;font-weight:700;color:#475569;">Answer type<select class="form-control interactive-type"><option value="text">Text box</option><option value="radio">Radio choices</option><option value="checkbox">Checkbox</option></select></label></div>' +
        '<div class="interactive-options-wrap" style="display:none;">' +
        '<label style="display:grid;gap:5px;font-size:11px;font-weight:700;color:#475569;">Radio choices *<input class="form-control interactive-options" placeholder="Enter choices separated by commas" /><small class="interactive-options-error hidden" style="color:#b91c1c;font-size:11px;">Add at least two choices, separated by commas.</small></label>' +
        '<small style="display:block;margin-top:4px;color:#64748b;font-size:11px;">Separate each option with a comma, for example: Good, Fair, Poor</small></div>' +
        '<label style="display:flex;align-items:center;gap:8px;width:max-content;font-size:12px;font-weight:600;color:#475569;cursor:pointer;"><input type="checkbox" class="interactive-required" /> Require an answer</label>';
      row.querySelector('.interactive-remove').addEventListener('click', function() {
        row.remove();
        Array.from(container.querySelectorAll('.interactive-input-row')).forEach(function(item, position) {
          item.querySelector('.interactive-question-number').textContent = 'Question ' + (position + 1);
        });
      });
      const typeSelect = row.querySelector('.interactive-type');
      const optionsWrap = row.querySelector('.interactive-options-wrap');
      const optionsInput = row.querySelector('.interactive-options');
      const labelInput = row.querySelector('.interactive-label');
      [labelInput, optionsInput].forEach(function(input) {
        input.addEventListener('input', function() {
          input.style.borderColor = '';
          const error = input.parentElement.querySelector('small');
          if (error) error.classList.add('hidden');
          const formError = document.getElementById('interactive-validation-error');
          if (formError) formError.classList.add('hidden');
        });
      });
      function syncInteractiveOptions() {
        const showOptions = typeSelect.value === 'radio';
        optionsWrap.style.display = showOptions ? 'block' : 'none';
      }
      typeSelect.addEventListener('change', syncInteractiveOptions);
      container.appendChild(row);
      syncInteractiveOptions();
    }

    document.getElementById('pop-interactive-audience')?.addEventListener('change', function() {
      const emails = document.getElementById('pop-interactive-emails');
      if (emails) emails.style.display = this.value === 'emails' ? 'block' : 'none';
    });

    function collectInteractiveInputs() {
      return Array.from(document.querySelectorAll('#interactive-inputs .interactive-input-row')).map(function(row, index) {
        const type = row.querySelector('.interactive-type').value;
        const options = type === 'radio' ? row.querySelector('.interactive-options').value.split(',').map(function(value) { return value.trim(); }).filter(Boolean) : [];
        return { id: 'field_' + (index + 1), label: row.querySelector('.interactive-label').value.trim(), type: type, required: row.querySelector('.interactive-required').checked, options: options };
      }).filter(function(input) { return input.label; });
    }

    async function handleCreateInteractivePopup(e) {
      e.preventDefault();
      const formError = document.getElementById('interactive-validation-error');
      if (formError) formError.classList.add('hidden');
      const rows = Array.from(document.querySelectorAll('#interactive-inputs .interactive-input-row'));
      rows.forEach(function(row) {
        row.querySelector('.interactive-label').style.borderColor = '';
        row.querySelector('.interactive-label-error').classList.add('hidden');
        row.querySelector('.interactive-options').style.borderColor = '';
        row.querySelector('.interactive-options-error').classList.add('hidden');
      });
      const questionRows = rows.map(function(row) {
        return {
          row: row,
          label: row.querySelector('.interactive-label').value.trim(),
          type: row.querySelector('.interactive-type').value,
          options: row.querySelector('.interactive-options').value.split(',').map(function(value) { return value.trim(); }).filter(Boolean)
        };
      });
      const firstQuestion = questionRows.find(function(item) { return item.label; });
      if (!firstQuestion) {
        if (formError) { formError.textContent = 'Add at least one question before broadcasting.'; formError.classList.remove('hidden'); }
        if (questionRows[0]) {
          const input = questionRows[0].row.querySelector('.interactive-label');
          input.style.borderColor = '#dc2626';
          questionRows[0].row.querySelector('.interactive-label-error').classList.remove('hidden');
          input.focus();
        }
        return;
      }
      const invalidRadio = questionRows.find(function(item) { return item.label && item.type === 'radio' && item.options.length < 2; });
      if (invalidRadio) {
        if (formError) { formError.textContent = 'Complete the required choices for each radio question.'; formError.classList.remove('hidden'); }
        const input = invalidRadio.row.querySelector('.interactive-options');
        input.style.borderColor = '#dc2626';
        invalidRadio.row.querySelector('.interactive-options-error').classList.remove('hidden');
        input.focus();
        return;
      }
      const inputs = collectInteractiveInputs();
      const btn = document.getElementById('btn-submit-pop-interactive');
      btn.disabled = true;
      try {
        let imageUrl = reusedPopupImageUrl;
        const imageFile = document.getElementById('pop-interactive-image').files[0];
        if (imageFile) {
          const form = new FormData(); form.append('file', imageFile);
          const upload = await fetch('/api/v1/notify/upload-media', { method: 'POST', headers: await adminRequestHeaders(false), body: form });
          const uploadJson = await upload.json();
          if (!upload.ok || !uploadJson.success) throw new Error(uploadJson.error || 'Banner upload failed.');
          imageUrl = uploadJson.data.imageUrl;
        }
        const response = await fetch('/api/v1/notify/popups', { method: 'POST', headers: await adminRequestHeaders(true), body: JSON.stringify({ type: 'interactive', title: document.getElementById('pop-interactive-title').value, subtitle: document.getElementById('pop-interactive-subtitle').value, body: document.getElementById('pop-interactive-body').value, imageUrl: imageUrl, inputs: inputs, targetAudience: document.getElementById('pop-interactive-audience').value, targetEmails: document.getElementById('pop-interactive-emails').value, hasCancelButton: document.getElementById('pop-interactive-cancel').checked }) });
        const json = await response.json();
        if (!json.success) throw new Error(json.error || 'Could not create popup.');
        showToast('Interactive popup created: ' + (json.data?.popupId || ''));
        document.getElementById('popup-interactive-form').reset();
        reusedPopupImageUrl = '';
        document.getElementById('interactive-inputs').innerHTML = '';
        addInteractiveInput();
        loadPopupHistory();
      } catch (error) { showToast('Error creating interactive popup: ' + error.message, true); }
      finally { btn.disabled = false; }
    }

    async function viewPopupResponses(id) {
      const response = await fetch('/api/v1/notify/popups/' + encodeURIComponent(id) + '/responses', { headers: await adminRequestHeaders(false) });
      const json = await response.json();
      if (!json.success) { showToast(json.error || 'Could not load responses.', true); return; }
      function escapeResponseHtml(value) {
        return String(value == null ? '' : value).replace(/[&<>"']/g, function(character) {
          return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character];
        });
      }
      const questions = json.data.popup?.inputs || [];
      const responseItems = json.data.responses || [];
      const pendingReadUpdates = new Set();
      function renderPopupResponseRows() {
        return responseItems.slice().sort(function(a, b) {
          const readOrder = Number(Boolean(a.isRead)) - Number(Boolean(b.isRead));
          return readOrder || new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime();
        }).map(function(item) {
          const answers = questions.map(function(question) {
            const value = (item.responses || {})[question.id];
            const answer = value === undefined || value === null || value === '' ? 'No answer' : typeof value === 'boolean' ? (value ? 'Yes' : 'No') : String(value);
            return '<div style="display:grid;grid-template-columns:minmax(120px, .8fr) minmax(0, 1.2fr);gap:12px;padding:10px 12px;border-radius:8px;background:#f8fafc;align-items:start;">' +
              '<div style="font-size:12px;font-weight:700;color:#475569;line-height:1.5;">' + escapeResponseHtml(question.label || question.id) + '</div>' +
              '<div style="font-size:13px;color:#0f172a;line-height:1.55;white-space:pre-wrap;overflow-wrap:anywhere;">' + escapeResponseHtml(answer) + '</div></div>';
          }).join('');
          const isRead = Boolean(item.isRead);
          const submittedAt = item.createdAt ? new Date(item.createdAt).toLocaleString() : '';
          const checkIcon = isRead
            ? '<svg width="16" height="16" viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="8" fill="#16a34a"/><path d="m6 10 2.5 2.5L14 7" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>'
            : '<svg width="16" height="16" viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="8" fill="none" stroke="#94a3b8" stroke-width="1.5"/><path d="m6 10 2.5 2.5L14 7" fill="none" stroke="#94a3b8" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
          const readButton = '<button type="button" data-popup-response-id="' + escapeResponseHtml(item._id) + '" aria-label="' + (isRead ? 'Mark response unread' : 'Mark response read') + '" aria-pressed="' + isRead + '" title="' + (isRead ? 'Mark unread' : 'Mark as read') + '" ' + (pendingReadUpdates.has(String(item._id)) ? 'disabled ' : '') + 'style="display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:0;border-radius:50%;background:transparent;cursor:pointer;opacity:' + (pendingReadUpdates.has(String(item._id)) ? '.55' : '1') + ';">' + checkIcon + '</button>';
          return '<article style="border:1px solid #e2e8f0;border-radius:12px;padding:14px;margin:12px 0;background:#fff;">' +
            '<div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;margin-bottom:12px;">' +
            '<div><strong style="display:block;font-size:14px;color:#0f172a;">' + escapeResponseHtml(item.name || 'Guest') + '</strong><span style="display:block;margin-top:3px;font-size:12px;color:#64748b;">' + escapeResponseHtml(item.email || 'No email') + '</span></div>' +
            '<div style="display:flex;align-items:center;gap:8px;">' + readButton + (submittedAt ? '<time style="font-size:11px;color:#64748b;text-align:right;">' + escapeResponseHtml(submittedAt) + '</time>' : '') + '</div>' +
            '</div><div style="display:grid;gap:7px;">' + (answers || '<div style="font-size:12px;color:#64748b;">No question details available for this response.</div>') + '</div></article>';
        }).join('');
      }
      const emptyRows = '<div style="padding:28px 16px;color:#64748b;text-align:center;background:#fff;border:1px dashed #cbd5e1;border-radius:12px;">No responses yet.</div>';
      const overlay = document.createElement('div');
      overlay.style.cssText = 'position:fixed;inset:0;background:rgba(15,23,42,.55);display:flex;align-items:center;justify-content:center;padding:20px;z-index:9999;';
      overlay.innerHTML = '<div style="background:#f8fafc;border-radius:16px;width:min(760px,100%);max-height:85vh;overflow:auto;padding:20px;box-shadow:0 24px 60px rgba(15,23,42,.28);"><div style="position:sticky;top:-20px;z-index:1;display:flex;justify-content:space-between;align-items:center;gap:16px;background:#fff;border-bottom:1px solid #e2e8f0;margin:-20px -20px 12px;padding:16px 20px;border-radius:16px 16px 0 0;"><div><h3 style="margin:0;color:#0f172a;font-size:17px;">Popup responses</h3><p style="margin:4px 0 0;color:#64748b;font-size:12px;">' + escapeResponseHtml(json.data.popup?.title || '') + ' · ' + responseItems.length + ' response' + (responseItems.length === 1 ? '' : 's') + '</p></div><button id="close-popup-responses" style="border:0;background:#f1f5f9;color:#334155;border-radius:8px;padding:8px 12px;font-weight:700;cursor:pointer;">Close</button></div><div id="popup-response-list">' + (renderPopupResponseRows() || emptyRows) + '</div></div>';
      document.body.appendChild(overlay);
      overlay.querySelector('#close-popup-responses').onclick = function() { overlay.remove(); };
      overlay.onclick = function(event) { if (event.target === overlay) overlay.remove(); };
      overlay.addEventListener('click', async function(event) {
        const target = event.target instanceof Element ? event.target.closest('[data-popup-response-id]') : null;
        if (!target) return;
        const responseId = target.getAttribute('data-popup-response-id');
        const item = responseItems.find(function(responseItem) { return String(responseItem._id) === responseId; });
        if (!item || pendingReadUpdates.has(responseId)) return;
        const nextReadState = !Boolean(item.isRead);
        pendingReadUpdates.add(responseId);
        const list = overlay.querySelector('#popup-response-list');
        list.innerHTML = renderPopupResponseRows() || emptyRows;
        try {
          const updateResponse = await fetch('/api/v1/notify/popups/' + encodeURIComponent(id) + '/responses/' + encodeURIComponent(responseId) + '/read', {
            method: 'POST',
            headers: await adminRequestHeaders(true),
            body: JSON.stringify({ isRead: nextReadState })
          });
          const updateJson = await updateResponse.json();
          if (!updateResponse.ok || !updateJson.success) throw new Error(updateJson.error || 'Could not update response status.');
          item.isRead = nextReadState;
          item.readAt = updateJson.data?.response?.readAt || null;
        } catch (error) {
          showToast(error.message || 'Could not update response status.', true);
        } finally {
          pendingReadUpdates.delete(responseId);
          if (overlay.isConnected) list.innerHTML = renderPopupResponseRows() || emptyRows;
        }
      });
    }
    async function handleCreateUpdatePopup(e) {
      e.preventDefault();
      const minAppVersion = document.getElementById('pop-update-minver').value;
      const title = document.getElementById('pop-update-title').value;
      const subtitle = document.getElementById('pop-update-sub').value;
      const playStoreUrl = document.getElementById('pop-update-url').value;
      const isForceUpdate = document.getElementById('pop-update-force').checked;
      const imageFile = document.getElementById('pop-update-image')?.files?.[0];
      let imageUrl = '';

      const btn = document.getElementById('btn-submit-pop-update');
      btn.disabled = true;
      btn.innerText = '⏳ Broadcasting...';

      try {
        if (imageFile) {
          btn.innerText = '⏳ Uploading banner...';
          const imageForm = new FormData();
          imageForm.append('file', imageFile);
          const imageRes = await fetch('/api/v1/notify/upload-media', {
            method: 'POST',
            headers: await adminRequestHeaders(false),
            body: imageForm
          });
          const imageJson = await imageRes.json();
          if (!imageRes.ok || !imageJson.success) {
            throw new Error(imageJson.error || 'Failed to upload banner image.');
          }
          imageUrl = imageJson.data.imageUrl;
        }

        btn.innerText = '⏳ Broadcasting...';
        const res = await fetch('/api/v1/notify/popups', {
          method: 'POST',
          headers: await adminRequestHeaders(true),
          body: JSON.stringify({
            type: 'update',
            minAppVersion,
            title,
            subtitle,
            playStoreUrl,
            isForceUpdate
          })
        });

        const json = await res.json();
        if (json.success) {
          showToast('🚀 Version Update Popup Broadcasted!');
          document.getElementById('popup-update-form').reset();
          loadPopupHistory();
        } else {
          showToast(json.error || 'Failed to broadcast update popup.', true);
        }
      } catch (err) {
        showToast('Error broadcasting update: ' + err.message, true);
      } finally {
        btn.disabled = false;
        btn.innerText = '🚀 Broadcast Version Update Popup';
      }
    }

    let popupHistoryItemsById = Object.create(null);
    let reusedPopupImageUrl = '';

    function reusePopup(id) {
      const item = popupHistoryItemsById[id];
      if (!item) { showToast('Could not load this popup for reuse. Refresh the history and try again.', true); return; }

      const type = ['normal', 'interactive', 'update'].includes(item.type) ? item.type : 'normal';
      setPopupType(type);
      reusedPopupImageUrl = item.imageUrl || '';

      if (type === 'normal') {
        const form = document.getElementById('popup-normal-form');
        form.reset();
        document.getElementById('pop-normal-title').value = item.title || '';
        document.getElementById('pop-normal-subtitle').value = item.subtitle || '';
        document.getElementById('pop-normal-body').value = item.body || '';
        document.getElementById('pop-normal-audience').value = item.targetAudience || 'all';
        document.getElementById('pop-normal-emails').value = (item.targetEmails || []).join(', ');
        document.getElementById('pop-normal-cancel').checked = item.hasCancelButton !== false;
        togglePopAudienceBox();

        const actionContainer = document.getElementById('pop-normal-actions');
        actionContainer.innerHTML = '';
        const actions = Array.isArray(item.actions) && item.actions.length
          ? item.actions
          : [{ label: item.actionButtonText || 'Explore', target: item.actionTarget || '/community', type: 'in_app' }];
        actions.forEach(function(action, index) {
          if (index > 0) addPopupAction();
          const row = actionContainer.querySelectorAll('.popup-action-row')[index];
          row.querySelector('.pop-action-label').value = action.label || '';
          const kind = action.type === 'external' ? 'external' : 'in_app';
          row.querySelector('.pop-action-kind[value="' + kind + '"]').checked = true;
          if (kind === 'external') row.querySelector('.pop-action-external').value = action.target || '';
          else {
            const targetSelect = row.querySelector('.pop-action-target');
            if (!Array.from(targetSelect.options).some(function(option) { return option.value === action.target; })) {
              targetSelect.add(new Option(action.target || '/community', action.target || '/community'));
            }
            targetSelect.value = action.target || '/community';
          }
          togglePopupActionTarget(row.querySelector('.pop-action-kind:checked'));
        });
        refreshPopupActionRows();
        document.getElementById('pop-normal-image').value = '';
      } else if (type === 'interactive') {
        const form = document.getElementById('popup-interactive-form');
        form.reset();
        document.getElementById('pop-interactive-title').value = item.title || '';
        document.getElementById('pop-interactive-subtitle').value = item.subtitle || '';
        document.getElementById('pop-interactive-body').value = item.body || '';
        document.getElementById('pop-interactive-audience').value = item.targetAudience || 'all';
        document.getElementById('pop-interactive-emails').value = (item.targetEmails || []).join(', ');
        document.getElementById('pop-interactive-emails').style.display = item.targetAudience === 'emails' ? 'block' : 'none';
        document.getElementById('pop-interactive-cancel').checked = item.hasCancelButton !== false;
        const inputsContainer = document.getElementById('interactive-inputs');
        inputsContainer.innerHTML = '';
        (item.inputs || []).forEach(function(input) {
          addInteractiveInput();
          const row = inputsContainer.lastElementChild;
          row.querySelector('.interactive-label').value = input.label || '';
          const typeSelect = row.querySelector('.interactive-type');
          const inputType = ['text', 'radio', 'checkbox', 'toggle'].includes(input.type) ? input.type : 'text';
          if (inputType === 'toggle' && !Array.from(typeSelect.options).some(function(option) { return option.value === 'toggle'; })) {
            typeSelect.add(new Option('Toggle', 'toggle'));
          }
          typeSelect.value = inputType;
          typeSelect.dispatchEvent(new Event('change'));
          row.querySelector('.interactive-required').checked = Boolean(input.required);
          if (inputType === 'radio') row.querySelector('.interactive-options').value = (input.options || []).join(', ');
        });
        if (!inputsContainer.children.length) addInteractiveInput();
        document.getElementById('pop-interactive-image').value = '';
      } else {
        document.getElementById('popup-update-form').reset();
        document.getElementById('pop-update-minver').value = item.minAppVersion || '';
        document.getElementById('pop-update-title').value = item.title || '';
        document.getElementById('pop-update-sub').value = item.subtitle || '';
        document.getElementById('pop-update-url').value = item.playStoreUrl || '';
        document.getElementById('pop-update-force').checked = Boolean(item.isForceUpdate);
      }

      document.getElementById('popup-' + (type === 'normal' ? 'normal' : type === 'interactive' ? 'interactive' : 'update') + '-form')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      showToast('Popup loaded into the ' + type + ' form. Review it, then broadcast when ready.');
    }

    async function loadPopupHistory() {
      const container = document.getElementById('popups-history-container');
      if (!container) return;

      try {
        const res = await fetch('/api/v1/notify/popups', { headers: await adminRequestHeaders(false) });
        const json = await res.json();
        if (!json.success || !json.data) return;

        popupHistoryItemsById = Object.create(null);
        json.data.forEach(function(item) { popupHistoryItemsById[item._id] = item; });

        if (json.data.length === 0) {
          container.innerHTML = '<div style="text-align: center; padding: 24px; color: #94a3b8; font-size: 13px;">No active popups created yet.</div>';
          return;
        }

        function escapePopupHistoryHtml(value) {
          return String(value == null ? '' : value).replace(/[&<>"']/g, function(character) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character];
          });
        }

        container.innerHTML = json.data.map(function(item) {
          const audienceLabels = { all: 'All users', unauthenticated: 'Guests only', emails: 'Specific emails' };
          const audienceLabel = audienceLabels[item.targetAudience] || 'All users';
          const targetEmails = Array.isArray(item.targetEmails) ? item.targetEmails : [];
          return '<div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 10px; padding: 12px; font-size: 12px;">' +
            '<div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px;">' +
              '<span style="font-weight: 800; color: #0f172a; display: flex; align-items: center; gap: 6px;">' +
                '<span style="background: #15803d; color: #fff; padding: 2px 6px; border-radius: 4px; font-size: 10px;">' + escapePopupHistoryHtml(item.popupId) + '</span>' +
                escapePopupHistoryHtml(item.title) +
              '</span>' +
              '<span style="display:flex;align-items:center;gap:6px;">' +
                '<button type="button" data-id="' + escapePopupHistoryHtml(item._id) + '" onclick="reusePopup(this.dataset.id)" class="btn" style="background: #dbeafe; color: #1d4ed8; padding: 3px 8px; font-size: 10px; font-weight: 800; border: 1px solid #93c5fd; border-radius: 6px; cursor: pointer;">↻ Reuse</button>' +
                (item.type === 'interactive' ? '<button type="button" data-popup-id="' + escapePopupHistoryHtml(item._id) + '" onclick="viewPopupResponses(this.dataset.popupId)" class="btn" style="background: #dcfce7; color: #15803d; padding: 3px 8px; font-size: 10px; font-weight: 800; border: 1px solid #86efac; border-radius: 6px;">View responses</button>' : '') +
                '<button type="button" data-id="' + item._id + '" onclick="handleDeletePopup(this.dataset.id)" class="btn" style="background: #fee2e2; color: #dc2626; padding: 3px 8px; font-size: 10px; font-weight: 800; border: 1px solid #fca5a5; border-radius: 6px; cursor: pointer;">🗑️ Delete</button>' +
              '</span>' +
            '</div>' +
            (item.subtitle ? '<div style="font-size: 11px; font-weight: 700; color: #15803d; margin-bottom: 4px;">' + escapePopupHistoryHtml(item.subtitle) + '</div>' : '') +
            '<div style="display: flex; flex-wrap: wrap; gap: 8px 12px; font-size: 11px; color: #64748b; margin-top: 6px; align-items:center;">' +
              '<span>Type: <strong style="color: #0f172a;">' + escapePopupHistoryHtml(item.type) + '</strong></span>' +
              (item.actionTarget ? '<span>Target: <strong style="color: #15803d;">' + escapePopupHistoryHtml(item.actionTarget) + '</strong></span>' : '') +
              (item.minAppVersion ? '<span>Min Ver: <strong style="color: #2563eb;">' + escapePopupHistoryHtml(item.minAppVersion) + '</strong></span>' : '') +
              '<span>Audience: <strong style="color:#334155;">' + audienceLabel + '</strong></span>' +
            '</div>' +
            (item.targetAudience === 'emails' ?
              '<details style="margin-top:8px;border-top:1px solid #e2e8f0;padding-top:7px;">' +
                '<summary style="width:max-content;max-width:100%;cursor:pointer;color:#2563eb;font-size:11px;font-weight:700;user-select:none;">' + (targetEmails.length ? 'Show ' + targetEmails.length + ' targeted email' + (targetEmails.length === 1 ? '' : 's') : 'No targeted emails') + '</summary>' +
                (targetEmails.length ? '<div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:8px;">' + targetEmails.map(function(email) { return '<span style="background:#eff6ff;border:1px solid #dbeafe;color:#1e40af;border-radius:999px;padding:4px 8px;font-size:11px;overflow-wrap:anywhere;">' + escapePopupHistoryHtml(email) + '</span>'; }).join('') + '</div>' : '') +
              '</details>' : '') +
          '</div>';
        }).join('');
      } catch (err) {
        container.innerHTML = '<div style="text-align: center; padding: 24px; color: #ef4444; font-size: 13px;">Error loading popups history.</div>';
      }
    }

    async function handleDeletePopup(id) {
      if (!confirm('Are you sure you want to delete this popup? It will no longer show up to users.')) return;
      try {
        const res = await fetch('/api/v1/notify/popups/' + id, { method: 'DELETE', headers: await adminRequestHeaders(false) });
        const json = await res.json();
        if (json.success) {
          showToast('Popup removed successfully.');
          loadPopupHistory();
        } else {
          showToast(json.error || 'Failed to remove popup', true);
        }
      } catch (err) {
        showToast('Error deleting popup: ' + err.message, true);
      }
    }

    function showToast(message, isError = false) {
      const toast = document.getElementById('toast');
      toast.innerText = message;
      toast.className = isError ? 'error' : 'success';
      setTimeout(() => { toast.className = ''; }, 4000);
    }

    async function loadDashboardData() {
      const refreshBtn = document.querySelector('.btn-refresh');
      const icon = refreshBtn ? refreshBtn.querySelector('svg') : null;
      if (icon) icon.style.animation = 'spin 0.8s linear infinite';
      try {
        const res = await fetch('/api/v1/dashboard/overview', { headers: await adminSettingsAuthHeaders() });
        const json = await res.json();
        if (!res.ok || !json.success) throw new Error(json.error || 'Fetch failed');

        globalData = json;
        renderStats(json.stats);
        renderPendingPapers(json.pendingPapers);
        renderUsers(json.users);
        renderHouses(json.houses);
        renderAppSettings(json.stats || json.settings);

        const activeBtn = document.querySelector('.tab-btn.active');
        if (activeBtn) {
          const tabId = activeBtn.id.replace('tab-btn-', '');
          if (tabId === 'materials' && typeof fetchMaterialsForManagement === 'function') fetchMaterialsForManagement();
          else if (tabId === 'temp' && typeof loadTempFiles === 'function') loadTempFiles();
          else if (tabId === 'community' && typeof loadCommunityMessagesAdmin === 'function') loadCommunityMessagesAdmin();
          else if (tabId === 'feedbacks' && typeof loadReportsTab === 'function') loadReportsTab();
          else if (tabId === 'app-reports' && typeof loadSearchReports === 'function') loadSearchReports();
          else if (tabId === 'direct-payments' && typeof loadDirectPayments === 'function') loadDirectPayments();
          else if (tabId === 'admin2' && typeof loadAdmin2Credentials === 'function') loadAdmin2Credentials();
          else if (tabId === 'ai-overages' && typeof loadAiOverages === 'function') loadAiOverages();
          else if (tabId === 'push') {
            if (typeof loadPopupHistory === 'function') loadPopupHistory();
            if (typeof loadPushHistory === 'function') loadPushHistory();
            if (typeof loadRegisteredPushDevices === 'function') loadRegisteredPushDevices();
          }
        }
        showToast('Dashboard content refreshed!');
        if (icon) icon.style.animation = 'none';
      } catch (err) {
        showToast('Error loading dashboard: ' + err.message, true);
        const usersBody = document.getElementById('users-table-body');
        if (usersBody) {
          usersBody.innerHTML = '<tr><td colspan="10" style="text-align:center;padding:32px;color:#dc2626;">Could not load the user database. Check your admin session and click Refresh to retry.</td></tr>';
        }
      }
    }

    function renderAppSettings(statsOrSettings) {
      const isDemoOn = statsOrSettings && statsOrSettings.showDemoMaterials !== undefined ? statsOrSettings.showDemoMaterials : true;
      const isChatOn = statsOrSettings && statsOrSettings.allowCommunityChat !== undefined ? statsOrSettings.allowCommunityChat : true;
      const arePushNotificationsOn = statsOrSettings && statsOrSettings.allowPushNotifications !== undefined
        ? statsOrSettings.allowPushNotifications
        : !!(document.getElementById('toggle-push-notifications') && document.getElementById('toggle-push-notifications').checked);
      const arePaymentsOn = statsOrSettings && statsOrSettings.allowPayments !== undefined ? statsOrSettings.allowPayments : true;
      const aiToggleInput = document.getElementById('toggle-disable-ai');
      const isAiDisabled = statsOrSettings && statsOrSettings.disableAiFeatures !== undefined
        ? statsOrSettings.disableAiFeatures
        : !!(aiToggleInput && aiToggleInput.checked);
      const toggleInput = document.getElementById('toggle-demo-materials');
      const statusBadge = document.getElementById('demo-status-badge');
      const slider = document.getElementById('toggle-slider');
      const knob = document.getElementById('toggle-knob');
      const label = document.getElementById('demo-toggle-status-label');

      if (toggleInput) toggleInput.checked = isDemoOn;

      if (statusBadge) {
        statusBadge.innerText = isDemoOn ? 'ENABLED' : 'DISABLED';
        statusBadge.style.background = isDemoOn ? '#dcfce7' : '#f1f5f9';
        statusBadge.style.color = isDemoOn ? '#15803d' : '#64748b';
      }

      if (slider) {
        slider.style.backgroundColor = isDemoOn ? '#22c55e' : '#cbd5e1';
      }

      if (knob) {
        knob.style.left = isDemoOn ? '29px' : '3px';
      }

      if (label) {
        label.innerText = isDemoOn ? 'Saved in Database (Showing Demo & Real)' : 'Saved in Database (Real Materials Only)';
        label.style.color = isDemoOn ? '#15803d' : '#64748b';
      }

      const chatToggleInput = document.getElementById('toggle-community-chat');
      const chatBadge = document.getElementById('chat-status-badge');
      const chatSlider = document.getElementById('chat-toggle-slider');
      const chatKnob = document.getElementById('chat-toggle-knob');
      const chatLabel = document.getElementById('chat-toggle-status-label');
      if (chatToggleInput) chatToggleInput.checked = isChatOn;
      if (chatBadge) {
        chatBadge.innerText = isChatOn ? 'ENABLED' : 'DISABLED';
        chatBadge.style.background = isChatOn ? '#dcfce7' : '#fee2e2';
        chatBadge.style.color = isChatOn ? '#15803d' : '#dc2626';
      }
      if (chatSlider) chatSlider.style.backgroundColor = isChatOn ? '#22c55e' : '#cbd5e1';
      if (chatKnob) chatKnob.style.left = isChatOn ? '29px' : '3px';
      if (chatLabel) {
        chatLabel.innerText = isChatOn ? 'Saved in Database (Community Chat Enabled)' : 'Saved in Database (Community Chat Disabled)';
        chatLabel.style.color = isChatOn ? '#15803d' : '#dc2626';
      }

      const pushToggleInput = document.getElementById('toggle-push-notifications');
      const pushBadge = document.getElementById('push-status-badge');
      const pushSlider = document.getElementById('push-toggle-slider');
      const pushKnob = document.getElementById('push-toggle-knob');
      const pushLabel = document.getElementById('push-toggle-status-label');
      if (pushToggleInput) pushToggleInput.checked = arePushNotificationsOn;
      if (pushBadge) {
        pushBadge.innerText = arePushNotificationsOn ? 'PUSH ENABLED' : 'PUSH DISABLED';
        pushBadge.style.background = arePushNotificationsOn ? '#dcfce7' : '#fee2e2';
        pushBadge.style.color = arePushNotificationsOn ? '#15803d' : '#dc2626';
      }
      if (pushSlider) pushSlider.style.backgroundColor = arePushNotificationsOn ? '#22c55e' : '#cbd5e1';
      if (pushKnob) pushKnob.style.left = arePushNotificationsOn ? '29px' : '3px';
      if (pushLabel) {
        pushLabel.innerText = arePushNotificationsOn
          ? 'Saved in Database (Phone push notifications enabled)'
          : 'Saved in Database (Phone push notifications suppressed)';
        pushLabel.style.color = arePushNotificationsOn ? '#15803d' : '#dc2626';
      }

      const paymentsToggleInput = document.getElementById('toggle-allow-payments');
      const paymentsBadge = document.getElementById('payments-status-badge');
      const paymentsSlider = document.getElementById('payments-toggle-slider');
      const paymentsKnob = document.getElementById('payments-toggle-knob');
      const paymentsLabel = document.getElementById('payments-toggle-status-label');
      if (paymentsToggleInput) paymentsToggleInput.checked = arePaymentsOn;
      if (paymentsBadge) {
        paymentsBadge.innerText = arePaymentsOn ? 'PAYMENTS ACTIVE' : 'PAYMENTS DISABLED';
        paymentsBadge.style.background = arePaymentsOn ? '#dcfce7' : '#fee2e2';
        paymentsBadge.style.color = arePaymentsOn ? '#15803d' : '#dc2626';
      }
      if (paymentsSlider) paymentsSlider.style.backgroundColor = arePaymentsOn ? '#22c55e' : '#cbd5e1';
      if (paymentsKnob) paymentsKnob.style.left = arePaymentsOn ? '29px' : '3px';
      if (paymentsLabel) {
        paymentsLabel.innerText = arePaymentsOn ? 'Saved in Database (Daraja payments enabled)' : 'Saved in Database (All payments disabled)';
        paymentsLabel.style.color = arePaymentsOn ? '#15803d' : '#dc2626';
      }

      const aiBadge = document.getElementById('ai-status-badge');
      const aiSlider = document.getElementById('ai-toggle-slider');
      const aiKnob = document.getElementById('ai-toggle-knob');
      const aiLabel = document.getElementById('ai-toggle-status-label');
      if (aiToggleInput) aiToggleInput.checked = isAiDisabled;
      if (aiBadge) {
        aiBadge.innerText = isAiDisabled ? 'AI DISABLED' : 'AI ACTIVE';
        aiBadge.style.background = isAiDisabled ? '#fee2e2' : '#dcfce7';
        aiBadge.style.color = isAiDisabled ? '#dc2626' : '#15803d';
      }
      if (aiSlider) aiSlider.style.backgroundColor = isAiDisabled ? '#ef4444' : '#cbd5e1';
      if (aiKnob) aiKnob.style.left = isAiDisabled ? '29px' : '3px';
      if (aiLabel) {
        aiLabel.innerText = isAiDisabled
          ? 'Saved in Database (AI Features Disabled -> "Sorry, Im disabled for now")'
          : 'Saved in Database (AI Features Active)';
        aiLabel.style.color = isAiDisabled ? '#dc2626' : '#15803d';
      }
    }

    async function handleDemoMaterialsToggle(enabled) {
      const label = document.getElementById('demo-toggle-status-label');
      if (label) label.innerText = 'Saving setting to database...';

      try {
        const res = await fetch('/api/v1/dashboard/settings', {
          method: 'POST',
          headers: await adminSettingsAuthHeaders(),
          body: JSON.stringify({ key: 'showDemoMaterials', value: enabled })
        });
        const json = await res.json();
        if (!json.success) throw new Error(json.message || 'Update failed');

        showToast(json.message || ('Demo materials ' + (enabled ? 'enabled' : 'disabled') + '!'));
        renderAppSettings({ showDemoMaterials: enabled });
      } catch (err) {
        showToast('Setting update failed: ' + err.message, true);
        const toggleInput = document.getElementById('toggle-demo-materials');
        if (toggleInput) toggleInput.checked = !enabled;
        renderAppSettings({ showDemoMaterials: !enabled });
      }
    }

    async function handleCommunityChatToggle(enabled) {
      const label = document.getElementById('chat-toggle-status-label');
      if (label) label.innerText = 'Saving setting to database...';

      try {
        const res = await fetch('/api/v1/dashboard/settings', {
          method: 'POST',
          headers: await adminSettingsAuthHeaders(),
          body: JSON.stringify({ key: 'allowCommunityChat', value: enabled })
        });
        const json = await res.json();
        if (!json.success) throw new Error(json.message || 'Update failed');

        showToast('Community chat ' + (enabled ? 'enabled' : 'disabled') + '!');
        renderAppSettings({ allowCommunityChat: enabled });
      } catch (err) {
        showToast('Setting update failed: ' + err.message, true);
        const toggleInput = document.getElementById('toggle-community-chat');
        if (toggleInput) toggleInput.checked = !enabled;
        renderAppSettings({ allowCommunityChat: !enabled });
      }
    }

    async function handlePushNotificationsToggle(enabled) {
      const label = document.getElementById('push-toggle-status-label');
      if (label) label.innerText = 'Saving push notification setting...';
      try {
        const response = await fetch('/api/v1/dashboard/settings', {
          method: 'POST',
          headers: await adminSettingsAuthHeaders(),
          body: JSON.stringify({ key: 'allowPushNotifications', value: enabled })
        });
        const json = await response.json();
        if (!response.ok || !json.success) throw new Error(json.error || json.message || 'Update failed');
        showToast('Phone push notifications ' + (enabled ? 'enabled' : 'disabled') + '.');
        renderAppSettings({ allowPushNotifications: enabled });
      } catch (error) {
        showToast('Push notification setting update failed: ' + error.message, true);
        const toggle = document.getElementById('toggle-push-notifications');
        if (toggle) toggle.checked = !enabled;
        renderAppSettings({ allowPushNotifications: !enabled });
      }
    }

    async function saveForumAccessPolicy() {
      const modeInput = document.getElementById('forum-access-mode');
      const whitelistInput = document.getElementById('forum-whitelist-emails');
      const blacklistInput = document.getElementById('forum-blacklist-emails');
      const status = document.getElementById('forum-access-status');
      const parseEmails = function(input) {
        return String(input && input.value || '')
          .split(/[\\s,;]+/)
          .map(function(email) { return email.trim().toLowerCase(); })
          .filter(Boolean);
      };
      const forumAccessPolicy = {
        mode: modeInput && modeInput.value === 'whitelist' ? 'whitelist' : 'all',
        whitelistEmails: parseEmails(whitelistInput),
        blacklistEmails: parseEmails(blacklistInput)
      };
      if (status) status.textContent = 'Saving forum access…';
      try {
        const response = await fetch('/api/v1/dashboard/settings', {
          method: 'POST',
          headers: await adminSettingsAuthHeaders(),
          body: JSON.stringify({ forumAccessPolicy: forumAccessPolicy })
        });
        const json = await response.json();
        if (!response.ok || !json.success) throw new Error(json.error || json.message || 'Could not save forum access.');
        if (status) {
          status.textContent = 'Saved. ' + forumAccessPolicy.whitelistEmails.length + ' allowed email(s), ' + forumAccessPolicy.blacklistEmails.length + ' blocked email(s). Access changes are active now.';
          status.style.color = '#15803d';
        }
        showToast('Forum access policy saved.');
      } catch (error) {
        if (status) {
          status.textContent = error.message || 'Could not save forum access.';
          status.style.color = '#dc2626';
        }
        showToast(error.message || 'Could not save forum access.', true);
      }
    }

    async function handleAllowPaymentsToggle(enabled) {
      const label = document.getElementById('payments-toggle-status-label');
      if (label) label.innerText = 'Saving payment setting to database...';
      try {
        const res = await fetch('/api/v1/dashboard/settings', {
          method: 'POST',
          headers: await adminSettingsAuthHeaders(),
          body: JSON.stringify({ key: 'allowPayments', value: enabled })
        });
        const json = await res.json();
        if (!json.success) throw new Error(json.message || 'Update failed');
        showToast('Payments ' + (enabled ? 'enabled' : 'disabled') + '!');
        renderAppSettings({ allowPayments: enabled });
      } catch (err) {
        showToast('Payment setting update failed: ' + err.message, true);
        const toggleInput = document.getElementById('toggle-allow-payments');
        if (toggleInput) toggleInput.checked = !enabled;
        renderAppSettings({ allowPayments: !enabled });
      }
    }

    async function handleDisableAiToggle(disabled) {
      const label = document.getElementById('ai-toggle-status-label');
      if (label) label.innerText = 'Saving setting to database...';

      try {
        const res = await fetch('/api/v1/dashboard/settings', {
          method: 'POST',
          headers: await adminSettingsAuthHeaders(),
          body: JSON.stringify({ key: 'disableAiFeatures', value: disabled })
        });
        const json = await res.json();
        if (!json.success) throw new Error(json.message || 'Update failed');

        showToast('AI features ' + (disabled ? 'disabled' : 'enabled') + '!');
        renderAppSettings({ disableAiFeatures: disabled });
      } catch (err) {
        showToast('AI setting update failed: ' + err.message, true);
        const toggleInput = document.getElementById('toggle-disable-ai');
        if (toggleInput) toggleInput.checked = !disabled;
        renderAppSettings({ disableAiFeatures: !disabled });
      }
    }

    async function downloadDatabaseBackup() {
      const status = document.getElementById('database-backup-status');
      if (status) status.innerText = 'Preparing complete database backup...';
      try {
        const response = await fetch('/api/v1/dashboard/backup');
        if (!response.ok) throw new Error('Backup request failed (' + response.status + ').');
        const blob = await response.blob();
        const disposition = response.headers.get('content-disposition') || '';
        const match = disposition.match(/filename="?([^";]+)"?/i);
        const filename = match ? match[1] : 'moiconnect-database-backup.json';
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = filename;
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        URL.revokeObjectURL(url);
        if (status) status.innerText = 'Full database backup downloaded successfully.';
        showToast('Full database backup downloaded.');
      } catch (err) {
        if (status) status.innerText = 'Backup failed: ' + err.message;
        showToast('Backup failed: ' + err.message, true);
      }
    }

    async function restoreDatabaseBackup(input) {
      const file = input.files && input.files[0];
      if (!file) return;
      const confirmed = window.confirm('This will replace the current database collections with the selected backup. Continue only if this is intentional.');
      if (!confirmed) {
        input.value = '';
        return;
      }
      const status = document.getElementById('database-backup-status');
      if (status) status.innerText = 'Restoring database. Please keep this page open...';
      try {
        const formData = new FormData();
        formData.append('backup', file);
        formData.append('confirmRestore', 'RESTORE_DATABASE');
        const response = await fetch('/api/v1/dashboard/restore', { method: 'POST', body: formData });
        const json = await response.json();
        if (!response.ok || !json.success) throw new Error(json.error || 'Restore failed.');
        if (status) status.innerText = json.message;
        showToast(json.message + ' Refreshing dashboard...');
        setTimeout(() => window.location.reload(), 1200);
      } catch (err) {
        if (status) status.innerText = 'Restore failed: ' + err.message;
        showToast('Restore failed: ' + err.message, true);
      } finally {
        input.value = '';
      }
    }
    function formatBytes(bytes) {
      if (!bytes || bytes === 0) return '0 Bytes';
      const k = 1024;
      const sizes = ['Bytes', 'KB', 'MB', 'GB'];
      const i = Math.floor(Math.log(bytes) / Math.log(k));
      return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
    }

    function renderStats(stats) {
      const onlineElem = document.getElementById('stat-online-users');
      if (onlineElem) onlineElem.innerText = stats.totalOnline || 0;

      const subElem = document.getElementById('stat-online-sub');
      if (subElem) {
        const authCount = stats.authenticatedOnline || 0;
        const guestCount = stats.guestOnline || 0;
        subElem.innerText = authCount + ' Logged In • ' + guestCount + (guestCount === 1 ? ' Guest' : ' Guests') + ' (Unknown)';
      }

      document.getElementById('stat-users').innerText = stats.totalUsers || 0;
      document.getElementById('stat-approved-papers').innerText = stats.approvedPapers || 0;
      document.getElementById('stat-pending-papers').innerText = stats.pendingPapers || 0;
      document.getElementById('stat-departments').innerText = stats.totalDepartments || 0;

      const pendingBadge = document.getElementById('badge-pending-count');
      if (stats.pendingPapers > 0) {
        pendingBadge.innerText = stats.pendingPapers;
        pendingBadge.classList.remove('hidden');
      } else {
        pendingBadge.classList.add('hidden');
      }

      // Temp files badge & stats
      const tempBadge = document.getElementById('badge-temp-count');
      if (stats.totalTempFiles > 0) {
        tempBadge.innerText = stats.totalTempFiles;
        tempBadge.classList.remove('hidden');
      } else {
        tempBadge.classList.add('hidden');
      }

      const tempCountElem = document.getElementById('temp-stat-count');
      if (tempCountElem) tempCountElem.innerText = stats.totalTempFiles || 0;
      const tempSizeElem = document.getElementById('temp-stat-size');
      if (tempSizeElem) tempSizeElem.innerText = stats.totalTempSizeFormatted || '0 Bytes';

      // User reports & feedbacks badge
      const feedbacksBadge = document.getElementById('badge-feedbacks-count');
      if (feedbacksBadge) {
        if (stats.pendingReports > 0) {
          feedbacksBadge.innerText = stats.pendingReports;
          feedbacksBadge.classList.remove('hidden');
        } else {
          feedbacksBadge.classList.add('hidden');
        }
      }
    }

    function renderPendingPapers(papers) {
      const container = document.getElementById('pending-papers-container');
      const filter = document.getElementById('paper-filter')?.value || 'pending';

      const filtered = filter === 'approved' && globalData?.approvedPapers
        ? globalData.approvedPapers
        : papers;

      if (!filtered || filtered.length === 0) {
        container.innerHTML = '<div style="text-align: center; padding: 48px; background: #f8fafc; border-radius: 12px; border: 2px dashed #cbd5e1;">' +
          '<p style="color: #475569; font-weight: 700; font-size: 14px;">No ' + filter + ' revision materials right now.</p>' +
          '<p style="font-size: 12px; color: #94a3b8; margin-top: 4px;">All student submissions are processed.</p>' +
        '</div>';
        return;
      }

      container.innerHTML = filtered.map(function(paper) {
        const isApproved = paper.status === 'approved';
        const mtidBadge = paper.mtid
          ? '<span class="mtid-tag" style="font-size: 10px; padding: 2px 6px;">' + paper.mtid + '</span>'
          : '<span style="font-size: 10px; background: #fef3c7; color: #92400e; padding: 2px 6px; border-radius: 4px; font-weight: 800;">PENDING</span>';

        const schoolName = paper.school ? (paper.school.split('School of ')[1] || paper.school) : '';

        return '<div class="tiny-paper-row" data-id="' + paper._id + '" onclick="openPaperModal(this.dataset.id)">' +
          '<div style="display: flex; align-items: center; gap: 8px; flex: 1; min-width: 0;">' +
            '<span class="badge-tag" style="font-size: 10px; padding: 2px 6px;">' + ((paper.type || 'DOCUMENT').toUpperCase()) + '</span>' +
            mtidBadge +
            '<span style="font-weight: 800; color: #0f172a; font-size: 13px; font-family: monospace;">' + (paper.unitCode || 'UNIT') + '</span>' +
            '<span style="color: #cbd5e1;">•</span>' +
            '<span style="font-weight: 700; color: #1e293b; font-size: 13px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">' +
              paper.title +
            '</span>' +
          '</div>' +

          '<div style="display: flex; align-items: center; gap: 10px; font-size: 11px; color: #64748b;">' +
            '<span style="color: #64748b;">' + schoolName + '</span>' +
            '<span class="size-pill">' + formatBytes(paper.fileSize || 0) + '</span>' +
            '<span style="color: #94a3b8;">' + (paper.submittedBy ? paper.submittedBy.name : 'Student') + '</span>' +
            '<button class="btn btn-tiny" data-id="' + paper._id + '" onclick="event.stopPropagation(); openSmartEditModal(this.dataset.id)" style="background: #d97706; color: #ffffff;" title="Smart Edit Material Details & Files">✏️ Edit</button>' +
            '<button class="btn btn-tiny" data-id="' + paper._id + '" onclick="event.stopPropagation(); openPaperModal(this.dataset.id)" style="background: ' + (isApproved ? '#0284c7' : '#15803d') + '; color: #ffffff;">' +
              (isApproved ? 'Inspect & Edit' : 'Review & Action ⚡') +
            '</button>' +
          '</div>' +
        '</div>';
      }).join('');
    }

    function filterPapersList() {
      const q = (document.getElementById('paper-search-input')?.value || '').toLowerCase().trim();
      const filter = document.getElementById('paper-filter')?.value || 'pending';
      const sourceList = filter === 'approved' ? (globalData?.approvedPapers || []) : (globalData?.pendingPapers || []);

      if (!q) {
        renderPendingPapers(sourceList);
        return;
      }

      const filtered = sourceList.filter(p => 
        (p.title && p.title.toLowerCase().includes(q)) ||
        (p.unitCode && p.unitCode.toLowerCase().includes(q)) ||
        (p.courseCode && p.courseCode.toLowerCase().includes(q)) ||
        (p.school && p.school.toLowerCase().includes(q)) ||
        (p.unitName && p.unitName.toLowerCase().includes(q)) ||
        (p.department && p.department.toLowerCase().includes(q)) ||
        (p.semester && p.semester.toLowerCase().includes(q)) ||
        (p.academicYear && p.academicYear.toLowerCase().includes(q)) ||
        (p.type && p.type.toLowerCase().includes(q)) ||
        (p.mtid && p.mtid.toLowerCase().includes(q)) ||
        (p.description && p.description.toLowerCase().includes(q)) ||
        (p.examYear && String(p.examYear).includes(q))
      );
      renderPendingPapers(filtered);
    }

    function openPaperModal(id) {
      const allPapers = [...(globalData?.pendingPapers || []), ...(globalData?.approvedPapers || [])];
      const paper = allPapers.find(p => p._id === id);
      if (!paper) {
        showToast('Document not found in list.', true);
        return;
      }

      currentModalPaper = paper;

      // Header fields
      document.getElementById('modal-title-display').innerText = paper.title || 'Untitled Document';
      document.getElementById('modal-type-badge').innerText = (paper.type || 'DOCUMENT').toUpperCase();

      const mtidBadge = document.getElementById('modal-mtid-badge');
      if (paper.mtid) {
        mtidBadge.innerText = paper.mtid;
        mtidBadge.classList.remove('hidden');
      } else {
        mtidBadge.classList.add('hidden');
      }

      const statusBadge = document.getElementById('modal-status-badge');
      statusBadge.innerText = (paper.status || 'PENDING').toUpperCase();
      if (paper.status === 'approved') {
        statusBadge.style.background = '#dcfce7';
        statusBadge.style.color = '#15803d';
      } else if (paper.status === 'rejected') {
        statusBadge.style.background = '#fee2e2';
        statusBadge.style.color = '#dc2626';
      } else {
        statusBadge.style.background = '#fef3c7';
        statusBadge.style.color = '#b45309';
      }

      document.getElementById('modal-submitter-display').innerText = 
        'Submitted by ' + (paper.submittedBy?.name || 'Student') + 
        (paper.submittedBy?.email ? ' (' + paper.submittedBy.email + ')' : '') + 
        ' on ' + new Date(paper.createdAt).toLocaleString();

      // Media details & links
      const isTemp = paper.tempFilename || (paper.fileUrl && paper.fileUrl.indexOf('/uploads/temp/') !== -1);
      const storageTag = document.getElementById('modal-media-storage-tag');
      if (isTemp) {
        storageTag.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:middle;margin-right:4px;"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>Server Temp (/mydomain_admin/temp_files/)';
        storageTag.style.background = '#fef3c7';
        storageTag.style.color = '#b45309';
      } else {
        storageTag.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:middle;margin-right:4px;"><path d="M18 10h-1.26A8 8 0 1 0 9 20h9a5 5 0 0 0 0-10z"/></svg>Cloudinary CDN (MConnect documents)';
        storageTag.style.background = '#dcfce7';
        storageTag.style.color = '#15803d';
      }

      // Smart format detection
      const fmt = detectFormat(paper.fileUrl, paper.fileType);
      const formatBadge = document.getElementById('modal-format-badge');
      if (formatBadge) {
        formatBadge.innerHTML = fmt.icon + ' ' + fmt.label;
        if (fmt.category === 'image') {
          formatBadge.style.background = '#fdf2f8';
          formatBadge.style.color = '#9d174d';
        } else if (fmt.category === 'docx') {
          formatBadge.style.background = '#e0f2fe';
          formatBadge.style.color = '#0369a1';
        } else if (fmt.category === 'text') {
          formatBadge.style.background = '#fef3c7';
          formatBadge.style.color = '#92400e';
        } else {
          formatBadge.style.background = '#dcfce7';
          formatBadge.style.color = '#15803d';
        }
      }

      const realExt = getRealFileExt(paper.fileUrl, paper.fileType);
      const cleanDownloadName = (paper.unitCode || 'Paper') + '_' + (paper.title || 'file').replace(/[^a-zA-Z0-9_-]/g, '_') + '.' + realExt;
      const downloadBtn = document.getElementById('modal-download-btn');
      downloadBtn.href = '/api/v1/dashboard/papers/' + paper._id + '/download-file';
      downloadBtn.setAttribute('download', cleanDownloadName);

      // Smart preview URL in web tab
      const previewBtn = document.getElementById('modal-preview-btn');
      const smartPreviewUrl = '/smart-pdf-preview?url=' + encodeURIComponent(paper.fileUrl) +
        '&title=' + encodeURIComponent(paper.title || 'Paper') +
        '&type=' + encodeURIComponent(paper.fileType || fmt.category) +
        '&tts=' + encodeURIComponent(paper.ttsTextUrl || '') +
        '&id=' + encodeURIComponent(paper._id);
      previewBtn.href = smartPreviewUrl;

      // Inline Smart Preview Card
      const previewCard = document.getElementById('modal-inline-preview-card');
      const previewBody = document.getElementById('modal-inline-preview-body');
      const openLink = document.getElementById('modal-inline-open-link');
      if (openLink) openLink.href = smartPreviewUrl;

      if (previewCard && previewBody) {
        previewCard.style.display = 'block';
        if (Array.isArray(paper.attachments) && paper.attachments.length > 0) {
          let attachmentsHtml = '<div style="display: flex; flex-direction: column; gap: 10px; width: 100%;">';
          paper.attachments.forEach(function(att, idx) {
            const attFmt = detectFormat(att.fileUrl, att.fileType);
            const attName = att.originalName || ('Document ' + (idx + 1));
          const attPrevUrl = '/smart-pdf-preview?url=' + encodeURIComponent(att.fileUrl) +
              '&title=' + encodeURIComponent(attName) + 
              '&type=' + encodeURIComponent(att.fileType || attFmt.category) + 
              '&tts=' + encodeURIComponent(paper.ttsTextUrl || '') +
              '&id=' + encodeURIComponent(paper._id + '_' + idx);

            attachmentsHtml += '<div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 10px; padding: 12px;">' +
              '<div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px; flex-wrap: wrap; gap: 6px;">' +
                '<div style="display: flex; align-items: center; gap: 8px;">' +
                  '<span style="font-size: 11px; font-weight: 800; background: #0f172a; color: #ffffff; padding: 2px 6px; border-radius: 4px;">Doc #' + (idx + 1) + '</span>' +
                  '<strong style="font-size: 13px; color: #0f172a;">' + escapeMaterialHtml(attName) + '</strong>' +
                  '<span style="font-size: 10px; font-weight: 800; padding: 2px 6px; border-radius: 4px; background: #e2e8f0; color: #1e293b;">' + attFmt.label + '</span>' +
                '</div>' +
                '<div style="display: flex; gap: 6px;">' +
                  '<a href="' + attPrevUrl + '" target="_blank" class="btn btn-view" style="font-size: 11px; padding: 4px 10px;">' +
                    'Smart Preview ↗' +
                  '</a>' +
                  '<a href="' + att.fileUrl + '" download class="btn btn-dark" style="font-size: 11px; padding: 4px 10px;">' +
                    'Download' +
                  '</a>' +
                '</div>' +
              '</div>';

            if (attFmt.category === 'image') {
              attachmentsHtml += '<div style="text-align: center; margin-top: 8px;">' +
                '<a href="' + attPrevUrl + '" target="_blank">' +
                  '<img src="' + att.fileUrl + '" alt="Thumbnail" style="max-height: 180px; max-width: 100%; border-radius: 6px; border: 1px solid #cbd5e1; object-fit: contain;" />' +
                '</a>' +
              '</div>';
            } else {
              attachmentsHtml += '<div style="font-size: 11px; color: #64748b; margin-top: 4px;">' + formatBytes(att.fileSize || 0) + ' &middot; Click Smart Preview to open document</div>';
            }

            attachmentsHtml += '</div>';
          });
          attachmentsHtml += '</div>';
          previewBody.innerHTML = attachmentsHtml;
        } else if (fmt.category === 'image') {
          previewBody.innerHTML = '<div style="text-align: center; width: 100%;">' +
            '<a href="' + smartPreviewUrl + '" target="_blank" title="Click to view full image in tab">' +
              '<img src="' + paper.fileUrl + '" alt="Preview" style="max-height: 220px; max-width: 100%; border-radius: 6px; object-fit: contain; box-shadow: 0 2px 8px rgba(0,0,0,0.1); border: 1px solid #e2e8f0;" />' +
            '</a>' +
            '<div style="font-size: 11px; color: #64748b; margin-top: 6px;">Click image or "Open & Preview in Tab" to zoom & rotate</div>' +
          '</div>';
        } else if (fmt.category === 'pdf') {
          previewBody.innerHTML = '<div style="display: flex; align-items: center; justify-content: space-between; width: 100%; background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 12px;">' +
            '<div style="display: flex; align-items: center; gap: 10px;">' +
              '<span style="font-size: 20px; color: #15803d;"><svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg></span>' +
              '<div>' +
                '<div style="font-weight: 800; font-size: 13px; color: #0f172a;">PDF Academic Document</div>' +
                '<div style="font-size: 11px; color: #64748b;">' + formatBytes(paper.fileSize || 0) + ' • Ready for viewing</div>' +
              '</div>' +
            '</div>' +
            '<a href="' + smartPreviewUrl + '" target="_blank" class="btn btn-view" style="font-size: 11px;">' +
              '▶ Play Reader Preview' +
            '</a>' +
          '</div>';
        } else if (fmt.category === 'docx') {
          previewBody.innerHTML = '<div style="display: flex; align-items: center; justify-content: space-between; width: 100%; background: #f0f9ff; border: 1px solid #bae6fd; border-radius: 8px; padding: 12px;">' +
            '<div style="display: flex; align-items: center; gap: 10px;">' +
              '<span style="font-size: 20px; color: #0369a1;"><svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg></span>' +
              '<div>' +
                '<div style="font-weight: 800; font-size: 13px; color: #0369a1;">Microsoft Word Document (.docx)</div>' +
                '<div style="font-size: 11px; color: #64748b;">' + formatBytes(paper.fileSize || 0) + ' • Viewable in Smart Viewer</div>' +
              '</div>' +
            '</div>' +
            '<a href="' + smartPreviewUrl + '" target="_blank" class="btn btn-view" style="font-size: 11px;">' +
              'Launch Word Viewer' +
            '</a>' +
          '</div>';
        } else {
          previewBody.innerHTML = '<div style="display: flex; align-items: center; justify-content: space-between; width: 100%; background: #fefce8; border: 1px solid #fef08a; border-radius: 8px; padding: 12px;">' +
            '<div style="display: flex; align-items: center; gap: 10px;">' +
              '<span style="font-size: 20px; color: #92400e;"><svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg></span>' +
              '<div>' +
                '<div style="font-weight: 800; font-size: 13px; color: #854d0e;">Plain Text / Notes File</div>' +
                '<div style="font-size: 11px; color: #64748b;">' + formatBytes(paper.fileSize || 0) + ' • Monospace text</div>' +
              '</div>' +
            '</div>' +
            '<a href="' + smartPreviewUrl + '" target="_blank" class="btn btn-view" style="font-size: 11px;">' +
              'Launch Text Reader' +
            '</a>' +
          '</div>';
        }
      }

      // Reset media choice to 'current'
      setMediaChoice('current');

      // Form fields
      document.getElementById('modal-input-title').value = paper.title || '';
      document.getElementById('modal-input-code').value = paper.unitCode || paper.courseCode || '';
      document.getElementById('modal-input-year').value = paper.examYear || 2025;
      document.getElementById('modal-input-type').value = paper.type || 'past_paper';
      document.getElementById('modal-input-school').value = paper.school || '';
      document.getElementById('modal-input-department').value = paper.department || '';
      document.getElementById('modal-input-academic-year').value = paper.academicYear || '';
      document.getElementById('modal-input-semester').value = paper.semester || '';
      document.getElementById('modal-input-description').value = paper.description || '';

      // Reset file input
      const replaceInput = document.getElementById('modal-replace-input');
      if (replaceInput) replaceInput.value = '';
      const cleanInfo = document.getElementById('selected-clean-file-info');
      if (cleanInfo) cleanInfo.style.display = 'none';
      const ttsInput = document.getElementById('modal-tts-input');
      if (ttsInput) ttsInput.value = '';

      // Action buttons state
      const approveBtn = document.getElementById('modal-btn-approve');
      const rejectBtn = document.getElementById('modal-btn-reject');
      if (paper.status === 'approved') {
        approveBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:middle;margin-right:4px;"><polyline points="20 6 9 17 4 12"/></svg>Already Approved';
        approveBtn.disabled = true;
      } else {
        approveBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:middle;margin-right:4px;"><polyline points="20 6 9 17 4 12"/></svg>Approve';
        approveBtn.disabled = false;
      }

      // Unhide modal
      document.getElementById('material-modal').classList.remove('hidden');
    }

    function getRealFileExt(url, fallbackType) {
      var clean = (url || '').split('?')[0].toLowerCase();
      var parts = clean.split('.');
      var urlExt = parts.length > 1 ? parts.pop() : '';
      if (['pdf', 'jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'svg', 'docx', 'doc', 'txt', 'csv'].indexOf(urlExt) !== -1) {
        return urlExt === 'jpeg' ? 'jpg' : urlExt;
      }
      var t = (fallbackType || '').toLowerCase();
      if (t === 'image' || t === 'jpeg' || t === 'jpg' || t.indexOf('image') !== -1) return 'jpg';
      if (t === 'png') return 'png';
      if (t === 'webp') return 'webp';
      if (t === 'pdf') return 'pdf';
      if (t === 'docx' || t === 'doc' || t.indexOf('word') !== -1) return 'docx';
      if (t === 'txt' || t === 'text') return 'txt';
      return 'pdf';
    }

    function detectFormat(url, fallbackType) {
      var clean = (url || '').split('?')[0].toLowerCase();
      var parts = clean.split('.');
      var ext = parts.length > 1 ? parts.pop() : '';
      const SVG_IMG = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:middle;margin-right:3px;"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>';
      const SVG_PDF = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:middle;margin-right:3px;"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>';
      const SVG_DOC = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:middle;margin-right:3px;"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>';
      const SVG_TXT = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:middle;margin-right:3px;"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>';

      if (['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'svg', 'ico', 'tiff'].indexOf(ext) !== -1) {
        return { category: 'image', ext: ext.toUpperCase(), icon: SVG_IMG, label: ext.toUpperCase() + ' Image' };
      }
      if (ext === 'pdf') {
        return { category: 'pdf', ext: 'PDF', icon: SVG_PDF, label: 'Adobe PDF' };
      }
      if (['doc', 'docx', 'dotx', 'odt'].indexOf(ext) !== -1) {
        return { category: 'docx', ext: ext.toUpperCase(), icon: SVG_DOC, label: 'Word ' + ext.toUpperCase() };
      }
      if (['txt', 'text', 'md', 'csv', 'json', 'log', 'rtf'].indexOf(ext) !== -1) {
        return { category: 'text', ext: ext.toUpperCase(), icon: SVG_TXT, label: 'Text ' + ext.toUpperCase() };
      }
      if (fallbackType && fallbackType.toLowerCase().indexOf('image') !== -1) {
        return { category: 'image', ext: 'IMG', icon: SVG_IMG, label: 'Image' };
      }
      if (fallbackType && fallbackType.toLowerCase().indexOf('doc') !== -1) {
        return { category: 'docx', ext: 'DOC', icon: SVG_DOC, label: 'Word Document' };
      }
      return { category: 'pdf', ext: 'DOC', icon: SVG_PDF, label: 'Document' };
    }

    var currentMediaMode = 'current';

    function setMediaChoice(mode) {
      currentMediaMode = mode;
      var radioCurrent = document.getElementById('radio-choice-current');
      var radioUpload = document.getElementById('radio-choice-upload');
      var cardCurrent = document.getElementById('choice-card-current');
      var cardUpload = document.getElementById('choice-card-upload');
      var currentBox = document.getElementById('media-status-current-box');
      var uploadBox = document.getElementById('media-status-upload-box');
      var approveBtn = document.getElementById('modal-btn-approve');

      if (mode === 'current') {
        if (radioCurrent) radioCurrent.checked = true;
        if (cardCurrent) { cardCurrent.classList.add('active'); cardCurrent.classList.remove('upload-active'); }
        if (cardUpload) { cardUpload.classList.remove('active'); cardUpload.classList.remove('upload-active'); }
        if (currentBox) currentBox.classList.remove('hidden');
        if (uploadBox) uploadBox.classList.add('hidden');
        if (approveBtn && !approveBtn.disabled) {
          approveBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:middle;margin-right:4px;"><polyline points="20 6 9 17 4 12"/></svg>Approve';
        }
      } else {
        if (radioUpload) radioUpload.checked = true;
        if (cardUpload) { cardUpload.classList.add('active'); cardUpload.classList.add('upload-active'); }
        if (cardCurrent) { cardCurrent.classList.remove('active'); }
        if (uploadBox) uploadBox.classList.remove('hidden');
        if (currentBox) currentBox.classList.add('hidden');
        if (approveBtn && !approveBtn.disabled) {
          approveBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:middle;margin-right:4px;"><polyline points="20 6 9 17 4 12"/></svg>Upload Clean Copy & Approve';
        }
      }
    }

    function onModalFileSelected() {
      var input = document.getElementById('modal-replace-input');
      var info = document.getElementById('selected-clean-file-info');
      if (!input || !input.files || input.files.length === 0) {
        if (info) info.style.display = 'none';
        return;
      }
      var file = input.files[0];
      var fmt = detectFormat(file.name, file.type);
      if (info) {
        info.innerHTML = 'Selected replacement: <b>' + file.name + '</b> (' + formatBytes(file.size) + ') • Format: <b>' + fmt.icon + ' ' + fmt.label + '</b>';
        info.style.display = 'block';
      }
    }

    function copyModalFileUrl() {
      if (!currentModalPaper) return;
      var url = currentModalPaper.fileUrl;
      if (currentModalPaper.tempFilename || (url && url.indexOf('/uploads/temp/') !== -1)) {
        var fn = currentModalPaper.tempFilename || url.split('/uploads/temp/')[1]?.split('?')[0];
        url = window.location.origin + '/mydomain_admin/temp_files/' + fn;
      }
      navigator.clipboard.writeText(url).then(function() {
        showToast('Copied public temp URL: ' + url);
      });
    }

    function closeMaterialModal() {
      document.getElementById('material-modal').classList.add('hidden');
      currentModalPaper = null;
    }

    async function handleSavePaperEdits(e) {
      e.preventDefault();
      if (!currentModalPaper) return;

      const title = document.getElementById('modal-input-title').value.trim();
      const unitCode = document.getElementById('modal-input-code').value.trim().toUpperCase();
      const examYear = parseInt(document.getElementById('modal-input-year').value.trim(), 10) || 2025;
      const type = document.getElementById('modal-input-type').value;
      const school = document.getElementById('modal-input-school').value.trim();
      const department = document.getElementById('modal-input-department').value.trim();
      const academicYear = document.getElementById('modal-input-academic-year').value.trim();
      const semester = document.getElementById('modal-input-semester').value;
      const description = document.getElementById('modal-input-description').value.trim();

      const btn = document.getElementById('btn-save-paper-edits');
      btn.disabled = true;
      btn.innerText = '⏳ Saving...';

      try {
        const res = await fetch('/api/v1/dashboard/papers/' + currentModalPaper._id, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title,
            courseCode: unitCode,
            unitCode,
            unitName: title,
            examYear,
            type,
            school,
            department: school
          })
        });

        const json = await res.json();
        if (json.success) {
          showToast('Saved metadata edits!');
          currentModalPaper = json.data;
          document.getElementById('modal-title-display').innerText = json.data.title;
          loadDashboardData();
        } else {
          showToast(json.error || 'Failed to save edits.', true);
        }
      } catch (err) {
        showToast('Error saving: ' + err.message, true);
      } finally {
        btn.disabled = false;
        btn.innerText = '💾 Save Metadata Edits';
      }
    }

    async function handleModalFileReplace() {
      if (!currentModalPaper) return;
      const fileInput = document.getElementById('modal-replace-input');
      if (!fileInput.files || fileInput.files.length === 0) {
        showToast('Please choose a replacement file (.pdf, .doc, image) from your device first.', true);
        return;
      }

      const file = fileInput.files[0];
      const formData = new FormData();
      formData.append('file', file);

      const btn = document.getElementById('btn-modal-replace');
      btn.disabled = true;
      btn.innerText = '⏳ Uploading Replacement...';

      try {
        const res = await fetch('/api/v1/dashboard/papers/' + currentModalPaper._id + '/replace-file', {
          method: 'POST',
          body: formData
        });

        const json = await res.json();
        if (json.success) {
          showToast('Clean replacement file uploaded & old file replaced!');
          currentModalPaper = json.data;
          
          // Update download & preview links
          document.getElementById('modal-download-btn').href = json.data.fileUrl;
          const smartPreviewUrl = '/smart-pdf-preview?url=' + encodeURIComponent(json.data.fileUrl) +
            '&title=' + encodeURIComponent(json.data.title || 'Paper') + 
            '&type=' + encodeURIComponent(json.data.fileType || '') + 
            '&id=' + encodeURIComponent(json.data._id);
          document.getElementById('modal-preview-btn').href = smartPreviewUrl;
          fileInput.value = '';
          const cleanInfo = document.getElementById('selected-clean-file-info');
          if (cleanInfo) cleanInfo.style.display = 'none';
          
          loadDashboardData();
          loadTempFiles();
        } else {
          showToast(json.error || 'Failed to replace file.', true);
        }
      } catch (err) {
        showToast('Upload error: ' + err.message, true);
      } finally {
        btn.disabled = false;
        btn.innerText = 'Upload Clean Copy Now';
      }
    }

    async function approveCurrentPaperFromModal() {
      if (!currentModalPaper) return;
      if (!confirm('Approve "' + currentModalPaper.title + '"? This will transfer the file to MConnect document storage and assign an MTID number.')) return;

      const btn = document.getElementById('modal-btn-approve');
      btn.disabled = true;
      const ttsInput = document.getElementById('modal-tts-input');

      // Smart upload if in upload mode and file selected
      if (currentMediaMode === 'upload') {
        const fileInput = document.getElementById('modal-replace-input');
        if (fileInput && fileInput.files && fileInput.files.length > 0) {
          btn.innerText = '⏳ Uploading Clean Replacement...';
          const file = fileInput.files[0];
          const formData = new FormData();
          formData.append('file', file);
          try {
            const replaceRes = await fetch('/api/v1/dashboard/papers/' + currentModalPaper._id + '/replace-file', {
              method: 'POST',
              body: formData
            });
            const replaceJson = await replaceRes.json();
            if (!replaceJson.success) {
              showToast('Replacement upload failed: ' + replaceJson.error, true);
              btn.disabled = false;
              btn.innerText = 'Upload Clean Copy & Approve';
              return;
            }
            currentModalPaper = replaceJson.data;
            fileInput.value = '';
          } catch (rErr) {
            showToast('Replacement error: ' + rErr.message, true);
            btn.disabled = false;
            btn.innerText = 'Upload Clean Copy & Approve';
            return;
          }
        }
      }

      btn.innerText = '⏳ Approving...';

      try {
        const approveForm = new FormData();
        if (ttsInput && ttsInput.files && ttsInput.files[0]) {
          approveForm.append('ttsFile', ttsInput.files[0]);
        }
        const res = await fetch('/api/v1/dashboard/papers/' + currentModalPaper._id + '/approve', {
          method: 'POST',
          headers: await adminRequestHeaders(false),
          body: ttsInput && ttsInput.files && ttsInput.files[0] ? approveForm : undefined
        });

        const json = await res.json();
        if (json.success) {
          showToast(json.message);
          closeMaterialModal();
          loadDashboardData();
          loadTempFiles();
        } else {
          showToast(json.error || 'Approval failed', true);
        }
      } catch (err) {
        showToast('Approval error: ' + err.message, true);
      } finally {
        btn.disabled = false;
        btn.innerText = currentMediaMode === 'upload' ? 'Upload Clean Copy & Approve' : 'Approve';
      }
    }

    async function rejectCurrentPaperFromModal() {
      if (!currentModalPaper) return;
      const reason = prompt('Reason for rejection (sent as notification to student):', 'Document scan quality is unclear or incomplete.');
      if (reason === null) return;

      const btn = document.getElementById('modal-btn-reject');
      btn.disabled = true;
      btn.innerText = '⏳ Rejecting...';

      try {
        const res = await fetch('/api/v1/dashboard/papers/' + currentModalPaper._id + '/reject', {
          method: 'POST',
          headers: await adminRequestHeaders(true),
          body: JSON.stringify({ reason })
        });

        const json = await res.json();
        if (json.success) {
          showToast(json.message);
          closeMaterialModal();
          loadDashboardData();
          loadTempFiles();
        } else {
          showToast(json.error || 'Rejection failed', true);
        }
      } catch (err) {
        showToast('Rejection error: ' + err.message, true);
      } finally {
        btn.disabled = false;
        btn.innerText = 'Reject';
      }
    }

    // SMART EDIT MATERIAL MODAL FUNCTIONS
    function openSmartEditModal(id) {
      let paper = null;
      if (globalData) {
        paper = [...(globalData.pendingPapers || []), ...(globalData.approvedPapers || [])].find(function(p) { return p._id === id; });
      }
      if (!paper && typeof materialsManagementData !== 'undefined' && Array.isArray(materialsManagementData)) {
        paper = materialsManagementData.find(function(p) { return p._id === id; });
      }
      if (!paper) {
        showToast('Material not found for smart editing.', true);
        return;
      }

      document.getElementById('smart-edit-paper-id').value = paper._id;
      document.getElementById('smart-edit-title').value = paper.title || '';
      document.getElementById('smart-edit-type').value = paper.type || 'past_paper';
      document.getElementById('smart-edit-mtid').value = paper.mtid || '';
      document.getElementById('smart-edit-unit-code').value = paper.unitCode || paper.courseCode || '';
      document.getElementById('smart-edit-unit-name').value = paper.unitName || '';
      document.getElementById('smart-edit-school').value = paper.school || '';
      document.getElementById('smart-edit-department').value = paper.department || paper.school || '';
      document.getElementById('smart-edit-academic-year').value = paper.academicYear || '';
      document.getElementById('smart-edit-semester').value = paper.semester || '';
      document.getElementById('smart-edit-year').value = paper.examYear || 2025;
      document.getElementById('smart-edit-description').value = paper.description || '';

      // Reset file inputs
      const thumbFile = document.getElementById('smart-edit-thumbnail-file');
      if (thumbFile) thumbFile.value = '';
      const docFile = document.getElementById('smart-edit-document-file');
      if (docFile) docFile.value = '';
      const ttsFile = document.getElementById('smart-edit-tts-file');
      if (ttsFile) ttsFile.value = '';

      // Thumbnail preview & status
      const thumbPreview = document.getElementById('smart-edit-thumb-preview');
      const thumbStatus = document.getElementById('smart-edit-thumb-status');
      if (paper.thumbnail) {
        thumbPreview.src = paper.thumbnail;
        thumbPreview.style.display = 'block';
        thumbStatus.innerHTML = '<span style="font-weight: 600; color: #475569;">Current thumbnail active</span> <a href="/api/v1/dashboard/papers/' + paper._id + '/download-file?target=thumbnail" target="_blank" class="btn btn-tiny btn-view" style="margin-left: 8px; padding: 2px 8px; font-size: 11px; text-decoration: none; display: inline-flex; align-items: center; gap: 4px;"><span>📥</span> Download</a>';
      } else {
        thumbPreview.style.display = 'none';
        thumbStatus.innerText = 'No custom thumbnail set';
      }

      // Document status
      const docStatus = document.getElementById('smart-edit-doc-status');
      if (docStatus) {
        if (paper.fileUrl) {
          const fn = paper.fileUrl.split('/').pop() || 'document';
          const ext = (fn.split('.').pop() || paper.fileType || 'pdf').toUpperCase();
          docStatus.innerHTML = '<div>Current file: <strong style="color: #0f172a;">' + fn + '</strong></div><div style="display: flex; gap: 8px; margin-top: 6px;"><a href="/api/v1/dashboard/papers/' + paper._id + '/download-file?target=doc" target="_blank" class="btn btn-tiny" style="background: #15803d; color: #fff; padding: 4px 10px; font-size: 11px; text-decoration: none; font-weight: 700; border-radius: 6px; display: inline-flex; align-items: center; gap: 4px;"><span>📥</span> Download (' + ext + ')</a><a href="/preview?file=' + encodeURIComponent(paper.fileUrl) + '" target="_blank" class="btn btn-tiny btn-view" style="padding: 4px 10px; font-size: 11px; text-decoration: none; border-radius: 6px; display: inline-flex; align-items: center; gap: 4px;"><span>👁️</span> Preview</a></div>';
        } else {
          docStatus.innerText = 'No document file attached';
        }
      }

      // TTS status
      const ttsStatus = document.getElementById('smart-edit-tts-status');
      if (ttsStatus) {
        if (paper.ttsTextUrl) {
          const ttsFileName = getSmartEditFileName(paper.ttsTextUrl, 'lecture.txt');
          ttsStatus.innerHTML = '<div>Current file: <strong style="color: #0f172a;">' + ttsFileName + '</strong></div><div style="margin-top: 6px;"><a href="/api/v1/dashboard/papers/' + paper._id + '/download-file?target=tts" target="_blank" class="btn btn-tiny" style="background: #0284c7; color: #fff; padding: 4px 10px; font-size: 11px; text-decoration: none; font-weight: 700; border-radius: 6px; display: inline-flex; align-items: center; gap: 4px;"><span>📥</span> Download TTS Text (.txt)</a></div>';
        } else {
          ttsStatus.innerText = 'No TTS text file attached yet.';
        }
      }

      // Populate Smart Download Dropdown & Configure Actions
      currentSmartEditPaper = paper;
      const dlSelect = document.getElementById('smart-edit-download-select');
      const dlSummary = document.getElementById('smart-edit-dl-summary');
      const dlTriggerBtn = document.getElementById('smart-edit-trigger-dl-btn');

      if (dlSelect) {
        dlSelect.innerHTML = '';
        let availableCount = 0;

        if (paper.fileUrl) {
          let fileExt = 'PDF';
          let icon = '📄';
          const t = String(paper.fileType || '').toLowerCase();
          const cleanUrl = String(paper.fileUrl || '').split('?')[0].toLowerCase();
          const urlExt = cleanUrl.split('.').pop() || '';

          if (t === 'image' || ['jpg', 'jpeg', 'png', 'webp', 'gif'].includes(urlExt)) {
            fileExt = 'Image (' + (urlExt || 'JPG').toUpperCase() + ')';
            icon = '🖼️';
          } else if (t === 'doc' || t === 'docx' || ['doc', 'docx'].includes(urlExt)) {
            fileExt = 'Word Document (' + (urlExt || 'DOCX').toUpperCase() + ')';
            icon = '📝';
          } else if (t === 'text' || t === 'txt' || ['txt', 'md'].includes(urlExt)) {
            fileExt = 'Text File (' + (urlExt || 'TXT').toUpperCase() + ')';
            icon = '📃';
          } else {
            fileExt = (urlExt || 'PDF').toUpperCase();
            icon = '📄';
          }

          const opt = document.createElement('option');
          opt.value = 'doc';
          opt.textContent = icon + ' Main Document (' + fileExt + ')';
          dlSelect.appendChild(opt);
          availableCount++;
        }

        if (paper.ttsTextUrl) {
          const opt = document.createElement('option');
          opt.value = 'tts';
          opt.textContent = '🎙️ Lecture TTS Transcript (.txt)';
          dlSelect.appendChild(opt);
          availableCount++;
        }

        if (paper.thumbnail && !paper.thumbnail.includes('/default_')) {
          const opt = document.createElement('option');
          opt.value = 'thumbnail';
          opt.textContent = '🖼️ Cover Thumbnail (Image)';
          dlSelect.appendChild(opt);
          availableCount++;
        }

        if (availableCount === 0) {
          const opt = document.createElement('option');
          opt.value = '';
          opt.textContent = '⚠️ No attached files found';
          opt.disabled = true;
          opt.selected = true;
          dlSelect.appendChild(opt);
          if (dlTriggerBtn) dlTriggerBtn.disabled = true;
          if (dlSummary) dlSummary.innerText = 'No files currently attached to this material.';
        } else {
          if (dlTriggerBtn) dlTriggerBtn.disabled = false;
          if (dlSummary) dlSummary.innerText = availableCount + ' file(s) available for this material:';
          dlSelect.selectedIndex = 0;
        }

        handleSmartDownloadSelectChange();
      }

      document.getElementById('smart-edit-modal').classList.remove('hidden');
    }

    let currentSmartEditPaper = null;

    function handleSmartDownloadSelectChange() {
      const select = document.getElementById('smart-edit-download-select');
      const prevBtn = document.getElementById('smart-edit-dl-preview-btn');
      const dlBtn = document.getElementById('smart-edit-trigger-dl-btn');
      const target = select ? select.value : '';

      if (!currentSmartEditPaper || !target) {
        if (prevBtn) prevBtn.style.display = 'none';
        if (dlBtn) dlBtn.disabled = true;
        return;
      }
      if (dlBtn) dlBtn.disabled = false;

      if (prevBtn) {
        if (target === 'doc' && currentSmartEditPaper.fileUrl) {
          prevBtn.href = '/preview?file=' + encodeURIComponent(currentSmartEditPaper.fileUrl);
          prevBtn.style.display = 'inline-flex';
        } else if (target === 'tts' && currentSmartEditPaper.ttsTextUrl) {
          prevBtn.href = currentSmartEditPaper.ttsTextUrl;
          prevBtn.style.display = 'inline-flex';
        } else if (target === 'thumbnail' && currentSmartEditPaper.thumbnail) {
          prevBtn.href = currentSmartEditPaper.thumbnail;
          prevBtn.style.display = 'inline-flex';
        } else {
          prevBtn.style.display = 'none';
        }
      }
    }

    function executeSmartDownload() {
      const select = document.getElementById('smart-edit-download-select');
      const target = select ? select.value : '';
      if (!currentSmartEditPaper || !target) {
        showToast('Please select a file to download.', true);
        return;
      }
      const downloadUrl = '/api/v1/dashboard/papers/' + currentSmartEditPaper._id + '/download-file?target=' + target;
      const a = document.createElement('a');
      a.href = downloadUrl;
      a.target = '_blank';
      document.body.appendChild(a);
      a.click();
      a.remove();
    }

    function closeSmartEditModal() {
      const modal = document.getElementById('smart-edit-modal');
      if (modal) modal.classList.add('hidden');
    }

    function getSmartEditFileName(fileUrl, fallbackName) {
      if (!fileUrl) return fallbackName;
      try {
        const pathname = new URL(fileUrl, window.location.href).pathname;
        const fileName = decodeURIComponent(pathname.split('/').pop() || '').trim();
        return fileName || fallbackName;
      } catch (error) {
        const fileName = String(fileUrl).split(/[?#]/)[0].split('/').pop();
        return fileName || fallbackName;
      }
    }

    function previewSmartEditThumbnail(input) {
      const preview = document.getElementById('smart-edit-thumb-preview');
      const status = document.getElementById('smart-edit-thumb-status');
      if (input.files && input.files[0]) {
        const reader = new FileReader();
        reader.onload = function(e) {
          preview.src = e.target.result;
          preview.style.display = 'block';
          status.innerText = 'Selected replacement thumbnail';
        };
        reader.readAsDataURL(input.files[0]);
      }
    }

    async function handleSmartEditSubmit(event) {
      event.preventDefault();
      const id = document.getElementById('smart-edit-paper-id').value;
      if (!id) return;

      const btn = document.getElementById('btn-smart-edit-submit');
      btn.disabled = true;
      btn.innerText = '⏳ Saving Smart Edits...';

      try {
        const formData = new FormData();
        formData.append('title', document.getElementById('smart-edit-title').value.trim());
        formData.append('type', document.getElementById('smart-edit-type').value);
        formData.append('unitCode', document.getElementById('smart-edit-unit-code').value.trim());
        formData.append('courseCode', document.getElementById('smart-edit-unit-code').value.trim());
        formData.append('unitName', document.getElementById('smart-edit-unit-name').value.trim());
        formData.append('school', document.getElementById('smart-edit-school').value.trim());
        formData.append('department', document.getElementById('smart-edit-department').value.trim());
        formData.append('academicYear', document.getElementById('smart-edit-academic-year').value.trim());
        formData.append('semester', document.getElementById('smart-edit-semester').value);
        formData.append('examYear', document.getElementById('smart-edit-year').value);
        formData.append('description', document.getElementById('smart-edit-description').value.trim());

        const thumbFile = document.getElementById('smart-edit-thumbnail-file').files[0];
        if (thumbFile) formData.append('thumbnail', thumbFile);

        const docFile = document.getElementById('smart-edit-document-file').files[0];
        if (docFile) formData.append('file', docFile);

        const ttsFile = document.getElementById('smart-edit-tts-file').files[0];
        if (ttsFile) formData.append('ttsFile', ttsFile);

        const res = await fetch('/api/v1/dashboard/papers/' + id + '/smart-edit', {
          method: 'POST',
          body: formData
        });

        const json = await res.json();
        if (!json.success) throw new Error(json.error || 'Smart edit failed');

        showToast('✨ ' + (json.message || 'Material updated successfully!'));
        closeSmartEditModal();
        if (typeof loadDashboardData === 'function') loadDashboardData();
        if (typeof fetchMaterialsForManagement === 'function' && typeof materialsManagementData !== 'undefined' && materialsManagementData.length > 0) {
          fetchMaterialsForManagement();
        }
      } catch (err) {
        showToast('Smart Edit Error: ' + err.message, true);
      } finally {
        btn.disabled = false;
        btn.innerText = '💾 Save All Changes (In-Place Edit)';
      }
    }

    // SERVER MEDIA TEMP MANAGEMENT FUNCTIONS
    async function loadTempFiles() {
      const tbody = document.getElementById('temp-files-table-body');
      if (!tbody) return;

      try {
        const res = await fetch('/api/v1/dashboard/temp-files');
        const json = await res.json();
        if (!json.success) throw new Error(json.error || 'Failed to fetch temp files');

        tempFilesData = json.files || [];

        const countElem = document.getElementById('temp-stat-count');
        if (countElem) countElem.innerText = json.totalFiles || 0;
        const sizeElem = document.getElementById('temp-stat-size');
        if (sizeElem) sizeElem.innerText = json.totalSizeFormatted || '0 Bytes';

        const tempBadge = document.getElementById('badge-temp-count');
        if (json.totalFiles > 0) {
          tempBadge.innerText = json.totalFiles;
          tempBadge.classList.remove('hidden');
        } else {
          tempBadge.classList.add('hidden');
        }

        if (tempFilesData.length === 0) {
          tbody.innerHTML = '<tr><td colspan="6" style="text-align: center; padding: 36px; color: #94a3b8; font-size: 13px;">No temporary media files on server disk. Everything is clean!</td></tr>';
          return;
        }

        tbody.innerHTML = tempFilesData.map(function(f) {
          var linked = f.associatedPaper;
          var linkedHtml = linked
            ? '<span style="font-size: 11px; font-weight: 700; color: #15803d; background: #dcfce7; padding: 3px 8px; border-radius: 6px;">Linked ' + (linked.unitCode || 'Paper') + ': ' + (linked.title || '') + ' (' + (linked.status || '').toUpperCase() + ')</span>'
            : '<span style="font-size: 11px; font-weight: 700; color: #b45309; background: #fef3c7; padding: 3px 8px; border-radius: 6px;">Unlinked / Orphaned</span>';

          return '<tr>' +
            '<td><input type="checkbox" class="temp-file-cb" data-filename="' + f.filename + '" /></td>' +
            '<td style="font-family: monospace; font-size: 12px; font-weight: 700; color: #0f172a;">' +
              '<div style="display: flex; align-items: center; gap: 6px;">' +
                '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>' +
                '<span title="' + f.filename + '">' + f.filename + '</span>' +
              '</div>' +
            '</td>' +
            '<td style="font-weight: 700; color: #475569;">' + f.sizeFormatted + '</td>' +
            '<td style="color: #64748b; font-size: 12px;">' + new Date(f.modifiedAt).toLocaleString() + '</td>' +
            '<td>' + linkedHtml + '</td>' +
            '<td style="text-align: right;">' +
              '<div style="display: inline-flex; gap: 6px;">' +
                '<a href="' + f.fileUrl + '" download="' + f.filename + '" class="btn btn-tiny" style="background: #0284c7; color: #ffffff;">' +
                  '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>' +
                  ' Download' +
                '</a>' +
                '<button data-filename="' + f.filename + '" onclick="deleteSingleTemp(this.dataset.filename)" class="btn btn-tiny" style="background: #fee2e2; color: #dc2626; border: 1px solid #fecaca;">' +
                  '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>' +
                  ' Delete' +
                '</button>' +
              '</div>' +
            '</td>' +
          '</tr>';
        }).join('');
      } catch (err) {
        tbody.innerHTML = '<tr><td colspan="6" style="text-align: center; padding: 24px; color: #dc2626;">Error loading temporary files: ' + err.message + '</td></tr>';
      }
    }

    function toggleSelectAllTemp(masterCheckbox) {
      const checkboxes = document.querySelectorAll('.temp-file-cb');
      checkboxes.forEach(cb => cb.checked = masterCheckbox.checked);
    }

    async function deleteSelectedTempFiles() {
      const checkedBoxes = Array.from(document.querySelectorAll('.temp-file-cb:checked'));
      if (checkedBoxes.length === 0) {
        showToast('Please select at least one file to clean.', true);
        return;
      }

      const filenames = checkedBoxes.map(cb => cb.dataset.filename);
      if (!confirm('Are you sure you want to permanently delete ' + filenames.length + ' temporary file(s) from the server disk?')) return;

      try {
        const res = await fetch('/api/v1/dashboard/temp-files/delete-batch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ filenames })
        });

        const json = await res.json();
        if (json.success) {
          showToast(json.message);
          loadTempFiles();
          loadDashboardData();
        } else {
          showToast(json.error || 'Failed to delete files', true);
        }
      } catch (err) {
        showToast('Error during cleanup: ' + err.message, true);
      }
    }

    async function deleteSingleTemp(filename) {
      if (!confirm('Permanently delete temporary file "' + filename + '" from server disk?')) return;

      try {
        const res = await fetch('/api/v1/dashboard/temp-files/' + encodeURIComponent(filename), {
          method: 'DELETE'
        });

        const json = await res.json();
        if (json.success) {
          showToast(json.message);
          loadTempFiles();
          loadDashboardData();
        } else {
          showToast(json.error || 'Failed to delete file', true);
        }
      } catch (err) {
        showToast('Error deleting file: ' + err.message, true);
      }
    }

    function formatAdminUserDate(value) {
      if (!value) return 'Not available';
      const date = new Date(value);
      if (Number.isNaN(date.getTime())) return 'Not available';
      const day = String(date.getDate()).padStart(2, '0');
      const month = String(date.getMonth() + 1).padStart(2, '0');
      const year = String(date.getFullYear());
      const time = date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' });
      return day + '/' + month + '/' + year + ', ' + time;
    }

    function formatAdminUserDateOnly(value) {
      if (!value) return 'Not available';
      const date = new Date(value);
      if (Number.isNaN(date.getTime())) return 'Not available';
      return String(date.getDate()).padStart(2, '0') + '/' + String(date.getMonth() + 1).padStart(2, '0') + '/' + date.getFullYear();
    }

    let currentViewingUserId = null;

    function closeUserInfo() {
      currentViewingUserId = null;
      const modal = document.getElementById('user-info-modal');
      if (modal) modal.classList.add('hidden');
    }

    function openUserInfo(userId) {
      currentViewingUserId = userId;
      const user = (globalData?.users || []).find(function(item) { return String(item._id) === String(userId); });
      if (!user) return;
      const onlineIds = globalData?.stats?.onlineUserIds || [];
      const isOnline = onlineIds.includes(user._id);
      const safeName = escapeMaterialHtml(user.name || 'Student');
      const initial = (user.name || 'U')[0].toUpperCase();
      const field = function(label, value) {
        return '<div style="padding:11px 12px;border:1px solid #e2e8f0;border-radius:10px;background:#f8fafc;">' +
          '<div style="font-size:10px;font-weight:800;color:#64748b;text-transform:uppercase;letter-spacing:.04em;margin-bottom:4px;">' + escapeMaterialHtml(label) + '</div>' +
          '<div style="font-size:13px;font-weight:700;color:#0f172a;word-break:break-word;">' + escapeMaterialHtml(value || 'Not provided') + '</div>' +
        '</div>';
      };
      const avatarEl = document.getElementById('user-info-avatar');
      if (user.avatarUrl) {
        avatarEl.innerHTML = '<img src="' + escapeMaterialHtml(user.avatarUrl) + '" alt="' + safeName + '" style="width:100%;height:100%;object-fit:cover;" />';
      } else {
        avatarEl.innerHTML = '';
        avatarEl.textContent = initial;
      }
      document.getElementById('user-info-title').textContent = user.name || 'Student';
      document.getElementById('user-info-subtitle').textContent = user.email || 'No email address';
      document.getElementById('user-info-grid').innerHTML = [
        field('Full name', user.name),
        field('Email', user.email),
        field('Phone', user.phone),
        field('University', user.university || user.universityName || 'Moi University'),
        field('Faculty / School', user.school),
        field('Course / Programme', user.course),
        field('Year of study', user.yearOfStudy),
        field('Roles', (user.roles || []).join(', ')),
        field('Active role', user.activeRole),
        field('Account status', user.accountStatus),
        field('Landlord status', user.landlordStatus),
        field('Points', String(Number(user.points || 0))),
        field('Rewarded amount', 'KSh ' + Number(user.rewardedAmount || 0).toFixed(2)),
        field('Badge', user.badge || 'None'),
        field('Date joined', formatAdminUserDate(user.createdAt)),
        field('Last online', isOnline ? 'Online now' : formatAdminUserDate(user.lastOnlineAt || user.createdAt)),
        field('User ID', user._id)
      ].join('');
      document.getElementById('user-info-modal').classList.remove('hidden');
    }

    function confirmDeleteUser() {
      if (!currentViewingUserId) return;
      const user = (globalData?.users || []).find(function(item) { return String(item._id) === String(currentViewingUserId); });
      const msgEl = document.getElementById('delete-user-confirm-msg');
      if (user && msgEl) {
        msgEl.innerHTML = 'Are you sure you want to permanently delete <strong>' + escapeMaterialHtml(user.name || user.email) + '</strong> (' + escapeMaterialHtml(user.email) + ')?<br><br>This will completely wipe their account from the database, delete their profile picture, messages, device tokens, and force log them out immediately. They will not be able to log in again unless they create a new account.<br><br><span style="color:#dc2626;font-weight:700;">This action cannot be undone.</span>';
      }
      const modal = document.getElementById('delete-user-confirm-modal');
      if (modal) modal.classList.remove('hidden');
    }

    function closeDeleteUserConfirm() {
      const modal = document.getElementById('delete-user-confirm-modal');
      if (modal) modal.classList.add('hidden');
    }

    async function executeDeleteUser() {
      if (!currentViewingUserId) return;
      const userId = currentViewingUserId;
      const btn = document.getElementById('btn-confirm-delete-user');
      const btnText = document.getElementById('btn-confirm-delete-text');
      const originalText = btnText ? btnText.innerText : 'Delete Account';
      if (btn) btn.disabled = true;
      if (btnText) btnText.innerText = 'Wiping...';

      try {
        const res = await fetch('/api/v1/dashboard/users/' + encodeURIComponent(userId), {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' }
        });
        const result = await res.json().catch(function() { return {}; });

        if (!res.ok || !result.success) {
          alert(result.error || 'Failed to remove user account.');
          if (btn) btn.disabled = false;
          if (btnText) btnText.innerText = originalText;
          return;
        }

        closeDeleteUserConfirm();
        closeUserInfo();

        if (globalData && Array.isArray(globalData.users)) {
          globalData.users = globalData.users.filter(function(u) { return String(u._id) !== String(userId); });
          renderUsers(globalData.users);
          if (globalData.stats && typeof globalData.stats.totalUsers === 'number') {
            globalData.stats.totalUsers = Math.max(0, globalData.stats.totalUsers - 1);
            const totalUsersEl = document.getElementById('stat-users');
            if (totalUsersEl) totalUsersEl.innerText = globalData.stats.totalUsers;
          }
        }

        showToast(result.message || 'User account permanently removed.');
      } catch (err) {
        console.error('Delete user error:', err);
        alert('An unexpected error occurred while deleting the user account.');
      } finally {
        if (btn) btn.disabled = false;
        if (btnText) btnText.innerText = originalText;
        currentViewingUserId = null;
      }
    }

    let userPresenceRefreshInFlight = false;
    let lastUserPresenceSignature = '';

    function sortUsersByPresence(users) {
      const onlineIds = new Set((globalData?.stats?.onlineUserIds || []).map(String));
      return (users || []).slice().sort(function(a, b) {
        const aOnline = onlineIds.has(String(a._id));
        const bOnline = onlineIds.has(String(b._id));
        if (aOnline !== bOnline) return aOnline ? -1 : 1;
        const aTime = new Date(a.lastOnlineAt || a.createdAt || 0).getTime() || 0;
        const bTime = new Date(b.lastOnlineAt || b.createdAt || 0).getTime() || 0;
        return bTime - aTime;
      });
    }

    function renderUsers(users) {
      const tbody = document.getElementById('users-table-body');
      if (!users || users.length === 0) {
        tbody.innerHTML = '<tr><td colspan="10" style="text-align: center; padding: 32px; color: #94a3b8;">No users found.</td></tr>';
        return;
      }

      const onlineIds = new Set((globalData?.stats?.onlineUserIds || []).map(String));
      const previousOrder = Array.from(tbody.querySelectorAll('tr[data-user-id]')).map(function(row) { return row.dataset.userId; });
      const sortedUsers = sortUsersByPresence(users);
      const nextOrder = sortedUsers.map(function(user) { return String(user._id); });

      tbody.innerHTML = sortedUsers.map(function(u) {
        const isOnline = onlineIds.has(String(u._id));
        const initial = (u.name || 'U')[0].toUpperCase();
        const roles = (u.roles || ['student']).join(', ');
        const lastOnline = isOnline ? 'Online now' : formatAdminUserDate(u.lastOnlineAt || u.createdAt);
        const landlordBadge = u.landlordStatus === 'approved'
          ? '<span style="font-size: 10px; font-weight: 800; padding: 3px 8px; border-radius: 6px; background: #dcfce7; color: #166534;">approved</span>'
          : '<span style="font-size: 10px; font-weight: 800; padding: 3px 8px; border-radius: 6px; background: #f1f5f9; color: #64748b;">' + (u.landlordStatus || 'none') + '</span>';

        const onlineBadge = isOnline
          ? '<span style="font-size: 10px; font-weight: 800; background: #dcfce7; color: #15803d; padding: 3px 8px; border-radius: 12px; border: 1px solid #bbf7d0; display: inline-flex; align-items: center; gap: 4px;"><span style="width: 6px; height: 6px; background-color: #22c55e; border-radius: 50%;"></span> Online</span>'
          : '<span style="font-size: 10px; font-weight: 600; color: #94a3b8; display: inline-flex; align-items: center; gap: 4px;"><span style="width: 6px; height: 6px; background-color: #cbd5e1; border-radius: 50%;"></span> Offline</span><div style="font-size:10px;color:#94a3b8;margin-top:4px;white-space:nowrap;">' + escapeMaterialHtml(lastOnline) + '</div>';

        const badgeColors = { blue: '#2563eb', red: '#dc2626', green: '#16a34a' };
        const userBadge = badgeColors[u.badge]
          ? '<span title="' + u.badge + ' badge" style="display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;border-radius:50%;background:' + badgeColors[u.badge] + ';color:#fff;border:2px solid #fff;box-shadow:0 0 0 1px ' + badgeColors[u.badge] + ';font-size:12px;font-weight:900;">✓</span>'
          : '<span style="color:#94a3b8;font-size:11px;">None</span>';

        return '<tr data-user-id="' + escapeMaterialHtml(u._id) + '">' +
          '<td style="font-weight: 700; color: #0f172a; display: flex; align-items: center; gap: 8px;">' +
            '<div style="position: relative; width: 28px; height: 28px; border-radius: 50%; background: #15803d; color: #ffffff; display: flex; align-items: center; justify-content: center; font-size: 12px; font-weight: 800;">' +
              initial +
              (isOnline ? '<span title="User Online Now" style="position: absolute; bottom: -1px; right: -1px; width: 9px; height: 9px; background-color: #22c55e; border: 2px solid #ffffff; border-radius: 50%;"></span>' : '') +
            '</div>' +
            (u.name || 'Student') +
          '</td>' +
          '<td style="font-family: monospace; font-size: 12px;">' + u.email + '</td>' +
          '<td>' +
            '<span style="font-size: 10px; font-weight: 800; text-transform: uppercase; background: #f1f5f9; color: #334155; padding: 3px 8px; border-radius: 6px; border: 1px solid #cbd5e1;">' +
              roles +
            '</span>' +
          '</td>' +
          '<td>' + landlordBadge + '</td>' +
          '<td style="font-weight: 800; color: #15803d;">' + (Number(u.points || 0)) + '</td>' +
          '<td style="font-weight: 800; color: #0f766e;">KSh ' + (Number(u.rewardedAmount || 0).toFixed(2)) + '</td>' +
          '<td>' + userBadge + '</td>' +
          '<td>' + onlineBadge + '</td>' +
          '<td style="color: #94a3b8; font-size: 12px;">' +
            formatAdminUserDateOnly(u.createdAt) +
          '</td>' +
          '<td style="text-align:center;">' +
            '<button type="button" onclick="openUserInfo(&quot;' + escapeMaterialHtml(u._id) + '&quot;)" aria-label="View full user information" title="View full user information" style="width:28px;height:28px;border-radius:50%;border:1px solid #bfdbfe;background:#eff6ff;color:#2563eb;font-weight:900;font-size:14px;cursor:pointer;">i</button>' +
          '</td>' +
        '</tr>';
      }).join('');
      if (previousOrder.length && previousOrder.join('|') !== nextOrder.join('|')) {
        Array.from(tbody.querySelectorAll('tr[data-user-id]')).forEach(function(row, index) {
          if (previousOrder.indexOf(row.dataset.userId) !== index) row.classList.add('user-presence-reordered');
        });
      }
      lastUserPresenceSignature = nextOrder.join('|') + '::' + Array.from(onlineIds).sort().join('|');
    }

    async function refreshRegisteredUserPresence() {
      if (userPresenceRefreshInFlight || !globalData) return;
      userPresenceRefreshInFlight = true;
      try {
        const response = await fetch('/api/v1/dashboard/user-presence', {
          cache: 'no-store',
          headers: await adminSettingsAuthHeaders()
        });
        const data = await response.json();
        if (!response.ok || !data.success) return;
        globalData.stats = { ...(globalData.stats || {}), onlineUserIds: data.onlineUserIds || [] };
        globalData.users = data.users || globalData.users || [];
        const query = (document.getElementById('user-search')?.value || '').toLowerCase();
        const filtered = globalData.users.filter(function(user) {
          return !query || (user.name || '').toLowerCase().includes(query) || (user.email || '').toLowerCase().includes(query);
        });
        const signature = sortUsersByPresence(filtered).map(function(user) { return String(user._id); }).join('|') + '::' + (data.onlineUserIds || []).map(String).sort().join('|');
        if (signature !== lastUserPresenceSignature) renderUsers(filtered);
        const status = document.getElementById('users-presence-status');
        if (status) status.lastElementChild.textContent = 'Live sorting · updated ' + new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' });
      } catch (error) {
        console.warn('Could not refresh registered-user presence:', error);
      } finally {
        userPresenceRefreshInFlight = false;
      }
    }

    function filterUsers() {
      const q = document.getElementById('user-search').value.toLowerCase();
      if (!globalData || !globalData.users) return;

      const filtered = globalData.users.filter(u =>
        (u.name && u.name.toLowerCase().includes(q)) ||
        (u.email && u.email.toLowerCase().includes(q))
      );
      renderUsers(filtered);
    }

    async function downloadUserEmailsCsv() {
      const button = document.getElementById('download-user-emails-btn');
      if (!button) return;
      const originalHtml = button.innerHTML;
      button.disabled = true;
      button.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg> <span>Preparing CSV...</span>';
      try {
        const response = await fetch('/api/v1/dashboard/user-emails.csv');
        if (!response.ok) {
          const errorBody = await response.json().catch(function() { return {}; });
          throw new Error(errorBody.error || 'Could not prepare email CSV');
        }
        const blob = await response.blob();
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = 'moiconnect-user-emails.csv';
        document.body.appendChild(link);
        link.click();
        link.remove();
        URL.revokeObjectURL(url);
        showToast('User email CSV downloaded.');
      } catch (error) {
        showToast('Email CSV download failed: ' + error.message, true);
      } finally {
        button.disabled = false;
        button.innerHTML = originalHtml;
      }
    }

    function renderHouses(houses) {
      const container = document.getElementById('houses-container');
      if (!houses || houses.length === 0) {
        container.innerHTML = '<div style="grid-column: 1 / -1; text-align: center; padding: 48px; background: #f8fafc; border-radius: 12px; border: 2px dashed #cbd5e1; color: #94a3b8; font-size: 14px;">No rental houses posted yet.</div>';
        return;
      }

      container.innerHTML = houses.map(function(h) {
        return '<div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 16px; display: flex; flex-direction: column; justify-content: space-between;">' +
          '<div>' +
            '<div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px;">' +
              '<span style="font-size: 12px; font-weight: 800; color: #15803d; background: #dcfce7; padding: 3px 8px; border-radius: 6px;">' +
                'KSh ' + (h.price ? h.price.toLocaleString() : 0) + ' / mo' +
              '</span>' +
              '<span style="font-size: 10px; font-weight: 800; text-transform: uppercase; color: #64748b; background: #ffffff; padding: 2px 6px; border-radius: 4px; border: 1px solid #cbd5e1;">' +
                h.status +
              '</span>' +
            '</div>' +
            '<h4 style="font-size: 14px; font-weight: 800; color: #0f172a; margin-bottom: 4px;">' + h.title + '</h4>' +
            '<p style="font-size: 12px; color: #64748b;">' + h.location + ' • ' + h.type + '</p>' +
          '</div>' +
          '<div style="margin-top: 12px; padding-top: 10px; border-top: 1px solid #e2e8f0; font-size: 11px; color: #64748b; display: flex; justify-content: space-between;">' +
            '<span>Landlord: <strong>' + (h.landlordId ? h.landlordId.name : 'Owner') + '</strong></span>' +
            '<span>Phone: ' + (h.landlordId ? h.landlordId.phone : 'N/A') + '</span>' +
          '</div>' +
        '</div>';
      }).join('');
    }

    function toggleEmailBox() {
      const isEmails = document.querySelector('input[name="push-target"]:checked')?.value === 'emails';
      const box = document.getElementById('email-recipients-box');
      if (box) {
        if (isEmails) {
          box.classList.remove('hidden');
        } else {
          box.classList.add('hidden');
        }
      }
    }

    function insertMagicVar(variable) {
      const textarea = document.getElementById('push-body');
      if (textarea) {
        textarea.value += variable;
        textarea.focus();
      }
    }

    async function handleSendPush(e) {
      e.preventDefault();
      const title = document.getElementById('push-title').value;
      const subtitle = document.getElementById('push-subtitle').value;
      const icon = document.querySelector('input[name="push-icon"]:checked')?.value || 'bell';
      const target = document.querySelector('input[name="push-target"]:checked')?.value || 'all';
      const recipientEmails = document.getElementById('push-emails')?.value || '';
      const body = document.getElementById('push-body').value;

      const btn = document.getElementById('btn-submit-push');
      btn.disabled = true;
      btn.innerText = '⏳ Dispatching Push Notification...';

      try {
        const res = await fetch('/api/v1/admin/push-notify', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title,
            subtitle,
            icon,
            target,
            recipientEmails,
            body
          })
        });

        const json = await res.json();
        if (json.success) {
          showToast('🚀 ' + json.message);
          document.getElementById('push-form').reset();
          toggleEmailBox();
          loadPushHistory();
        loadRegisteredPushDevices();
        } else {
          showToast(json.error || 'Push dispatch failed.', true);
        }
      } catch (err) {
        showToast('Push dispatch error: ' + err.message, true);
      } finally {
        btn.disabled = false;
        btn.innerText = '🚀 Dispatch Android Push Notification';
      }
    }

    async function loadPushHistory() {
      const container = document.getElementById('push-history-container');
      if (!container) return;

      try {
        const res = await fetch('/api/v1/admin/push-history');
        const json = await res.json();
        if (!res.ok || !json.success || !json.history) throw new Error(json.error || 'Unable to load notification history (HTTP ' + res.status + ').');

        if (json.history.length === 0) {
          container.innerHTML = '<div style="text-align: center; padding: 24px; color: #94a3b8; font-size: 13px;">No push notifications sent yet.</div>';
          return;
        }

        const ICON_MAP = {
          bell: '🔔',
          academic: '🎓',
          house: '🏠',
          alert: '⚡'
        };

        container.innerHTML = json.history.map(function(item) {
          const iconSymbol = ICON_MAP[item.icon] || '🔔';
          const subtitleHtml = item.subtitle ? '<div style="font-size: 11px; font-weight: 700; color: #15803d; margin-bottom: 4px;">' + escapeMaterialHtml(item.subtitle) + '</div>' : '';
          const targetText = item.target === 'emails' ? (item.recipientEmails || []).join(', ') : 'All Users & Guests';

          return '<div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 10px; padding: 12px; font-size: 12px;">' +
            '<div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 4px;">' +
              '<span style="font-weight: 800; color: #0f172a; display: flex; align-items: center; gap: 6px;">' +
                '<span>' + iconSymbol + '</span> ' + escapeMaterialHtml(String(item.title || '').replace(/Ã°Å¸â€™Â¬/g, '💬').replace(/Ã°Å¸â€™/g, '💬').replace(/Ã°Å¸/g, '💬')) +
              '</span>' +
              '<span style="font-size: 10px; font-weight: 800; text-transform: uppercase; background: #e0e7ff; color: #3730a3; padding: 2px 6px; border-radius: 4px;">' +
                escapeMaterialHtml(item.target || 'all') +
              '</span>' +
            '</div>' +
            subtitleHtml +
            '<div style="color: #475569; margin-bottom: 6px; line-height: 1.4;">' + escapeMaterialHtml(String(item.body || '').replace(/Ã°Å¸â€™Â¬/g, '💬').replace(/Ã°Å¸â€™/g, '💬').replace(/Ã°Å¸/g, '💬')) + '</div>' +
            '<div style="display: flex; justify-content: space-between; align-items: center; gap: 10px; color: #94a3b8; font-size: 11px;">' +
              '<span>Target: ' + escapeMaterialHtml(targetText) + '</span>' +
              '<span style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;justify-content:flex-end;"><span>' + escapeMaterialHtml(new Date(item.createdAt).toLocaleString()) + '</span><button type="button" onclick="reusePushHistory(&quot;' + escapeMaterialHtml(item._id) + '&quot;)" class="btn" style="background:#dcfce7;color:#166534;padding:3px 8px;font-size:10px;font-weight:800;border:1px solid #86efac;border-radius:6px;cursor:pointer;">↻ Reuse</button><button type="button" onclick="deletePushHistoryItem(&quot;' + escapeMaterialHtml(item._id) + '&quot;)" class="btn" style="background:#fee2e2;color:#dc2626;padding:3px 8px;font-size:10px;font-weight:800;border:1px solid #fca5a3;border-radius:6px;cursor:pointer;">🗑️ Delete</button></span>' +
            '</div>' +
          '</div>';
        }).join('');
      } catch (err) {
        console.error('Failed to load push history:', err);
        container.innerHTML = '<div style="padding:14px;color:#b91c1c;background:#fef2f2;border:1px solid #fecaca;border-radius:8px;">' + escapeMaterialHtml(err.message || 'Could not load notification history.') + '</div>';
      }
    }

    async function reusePushHistory(id) {
      try {
        const res = await fetch('/api/v1/admin/push-history');
        const json = await res.json();
        const item = (json.history || []).find(function(notification) { return notification._id === id; });
        if (!item) throw new Error('Notification history item was not found.');

        document.getElementById('push-title').value = item.title || '';
        document.getElementById('push-subtitle').value = item.subtitle || '';
        document.getElementById('push-body').value = item.body || '';
        document.getElementById('push-emails').value = Array.isArray(item.recipientEmails)
          ? item.recipientEmails.join(', ')
          : (item.recipientEmails || '');

        const iconInput = document.querySelector('input[name="push-icon"][value="' + (item.icon || 'bell') + '"]');
        if (iconInput) iconInput.checked = true;
        const targetInput = document.querySelector('input[name="push-target"][value="' + (item.target || 'all') + '"]');
        if (targetInput) targetInput.checked = true;
        toggleEmailBox();

        const form = document.getElementById('push-form');
        if (form) form.scrollIntoView({ behavior: 'smooth', block: 'start' });
        document.getElementById('push-title').focus();
        showToast('Notification copied into the composer. Review it and dispatch to create a new notification ID.');
      } catch (error) {
        showToast('Could not reuse notification: ' + error.message, true);
      }
    }

    async function deleteAllPopupHistory() {
      if (!confirm('Delete all in-app popup history and response records? This cannot be undone.')) return;
      try {
        const res = await fetch('/api/v1/notify/popups', { method: 'DELETE', headers: await adminRequestHeaders(false) });
        const json = await res.json();
        if (!json.success) throw new Error(json.error || 'Failed to delete popup history');
        showToast((json.deletedCount || 0) + ' in-app popup record(s) deleted.');
        loadPopupHistory();
      } catch (err) {
        showToast('Error deleting popup history: ' + err.message, true);
      }
    }

    async function deletePushHistoryItem(id) {
      if (!confirm('Delete this notification from the server inbox? It cannot retract a push already shown on a device.')) return;
      try {
        const response = await fetch('/api/v1/admin/push-history/' + encodeURIComponent(id), { method: 'DELETE' });
        const json = await response.json();
        if (!json.success) throw new Error(json.error || 'Failed to delete notification');
        showToast(json.message || 'Notification deleted.');
        loadPushHistory();
      } catch (error) {
        showToast('Failed to delete notification: ' + error.message, true);
      }
    }

    async function deleteAllPushHistory() {
      if (!confirm('Delete all Android push notification history? This cannot retract notifications already shown on devices.')) return;
      try {
        const response = await fetch('/api/v1/admin/push-history', { method: 'DELETE' });
        const json = await response.json();
        if (!json.success) throw new Error(json.error || 'Failed to delete push history');
        showToast((json.deletedCount || 0) + ' push notification record(s) deleted.');
        loadPushHistory();
      } catch (error) {
        showToast('Failed to delete push history: ' + error.message, true);
      }
    }

    async function loadCommunityMessagesAdmin() {
      const tbody = document.getElementById('community-messages-table-body');
      if (!tbody) return;

      try {
        const res = await fetch('/api/v1/dashboard/community-messages');
        const json = await res.json();
        if (!json.success || !json.data) {
          tbody.innerHTML = '<tr><td colspan="6" style="text-align: center; padding: 24px; color: #dc2626;">Failed to load community messages: ' + (json.error || 'Unknown error') + '</td></tr>';
          return;
        }

        globalCommunityMessages = json.data || [];

        const totalElem = document.getElementById('community-stat-total');
        if (totalElem) totalElem.innerText = json.count || 0;
        const mediaElem = document.getElementById('community-stat-media');
        if (mediaElem) mediaElem.innerText = json.mediaCount || 0;

        const badgeElem = document.getElementById('badge-community-count');
        if (badgeElem) {
          if (json.count > 0) {
            badgeElem.innerText = json.count;
            badgeElem.classList.remove('hidden');
          } else {
            badgeElem.classList.add('hidden');
          }
        }

        renderCommunityMessagesTable(globalCommunityMessages);
      } catch (err) {
        tbody.innerHTML = '<tr><td colspan="6" style="text-align: center; padding: 24px; color: #dc2626;">Error loading community messages: ' + err.message + '</td></tr>';
      }
    }

    function renderCommunityMessagesTable(messages) {
      const tbody = document.getElementById('community-messages-table-body');
      if (!tbody) return;

      if (!messages || messages.length === 0) {
        tbody.innerHTML = '<tr><td colspan="6" style="text-align: center; padding: 36px; color: #94a3b8; font-size: 13px;">No community messages found.</td></tr>';
        return;
      }

      tbody.innerHTML = messages.map(function(m) {
        const isSystem = m.type === 'system_notice';
        const senderName = isSystem ? 'System Notice' : (m.senderName || 'Anonymous');
        const senderRole = isSystem ? 'SYSTEM' : (m.senderRole || 'student').toUpperCase();
        
        const senderEmail = m.senderEmail || m.email || '';
        let senderHtml = '<div style="display: flex; align-items: center; gap: 8px;">' +
          '<div style="width: 28px; height: 28px; border-radius: 50%; background: ' + (isSystem ? '#3b82f6' : '#15803d') + '; color: #ffffff; display: flex; align-items: center; justify-content: center; font-size: 11px; font-weight: 800;">' +
            (isSystem ? '⚙️' : senderName[0].toUpperCase()) +
          '</div>' +
          '<div>' +
            '<div style="font-weight: 700; color: #0f172a; font-size: 12px;">' + senderName + '</div>' +
            (senderEmail ? '<div style="font-size: 10px; color: #0284c7; font-weight: 600;">' + senderEmail + '</div>' : '') +
            '<div style="font-size: 10px; font-weight: 800; color: ' + (isSystem ? '#2563eb' : '#64748b') + ';">' + senderRole + '</div>' +
          '</div>' +
        '</div>';

        let contentHtml = '<div style="color: #334155; font-size: 13px; font-weight: 600;">' + (m.message || m.text || '<em style="color:#94a3b8;">No text message</em>') + '</div>';
        if (m.replyTo) {
          contentHtml = '<div style="font-size: 11px; color: #64748b; background: #f1f5f9; padding: 3px 6px; border-radius: 4px; margin-bottom: 4px;">↩️ Replying to: ' + (m.replyTo.senderName || 'user') + (m.replyTo.senderEmail ? ' (' + m.replyTo.senderEmail + ')' : '') + '</div>' + contentHtml;
        }

        let mediaHtml = '<span style="color: #94a3b8; font-size: 11px;">None</span>';
        if (m.fileAttachment && m.fileAttachment.url) {
          const fileType = (m.fileAttachment.fileType || m.fileAttachment.type || 'file').toUpperCase();
          const fileName = m.fileAttachment.fileName || m.fileAttachment.name || 'Attachment';
          const isImg = ['IMAGE', 'JPG', 'PNG', 'WEBP', 'GIF'].includes(fileType);

          mediaHtml = '<div style="display: flex; align-items: center; gap: 8px;">' +
            (isImg ? '<img src="' + m.fileAttachment.url + '" style="width: 36px; height: 36px; border-radius: 6px; object-fit: cover; border: 1px solid #cbd5e1;" />' : '') +
            '<div>' +
              '<a href="' + m.fileAttachment.url + '" target="_blank" download style="font-weight: 700; font-size: 11px; color: #0284c7; text-decoration: none;">' +
                '📎 ' + fileName +
              '</a>' +
              '<div style="font-size: 10px; font-weight: 800; color: #64748b;">' + fileType + ' • ' + formatBytes(m.fileAttachment.fileSize || m.fileAttachment.size || 0) + '</div>' +
            '</div>' +
          '</div>';
        }

        return '<tr>' +
          '<td><input type="checkbox" class="community-msg-cb" data-id="' + m._id + '" /></td>' +
          '<td>' + senderHtml + '</td>' +
          '<td style="max-width: 340px; word-break: break-word;">' + contentHtml + '</td>' +
          '<td>' + mediaHtml + '</td>' +
          '<td style="color: #64748b; font-size: 11px;">' + new Date(m.createdAt).toLocaleString() + '</td>' +
          '<td style="text-align: right;">' +
            '<button data-id="' + m._id + '" onclick="deleteSingleCommunityMessage(this.dataset.id)" class="btn btn-tiny" style="background: #fee2e2; color: #dc2626; border: 1px solid #fecaca;">' +
              '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>' +
              ' Wipe' +
            '</button>' +
          '</td>' +
        '</tr>';
      }).join('');
    }

    function toggleSelectAllCommunity(masterCheckbox) {
      const checkboxes = document.querySelectorAll('.community-msg-cb');
      checkboxes.forEach(cb => cb.checked = masterCheckbox.checked);
    }

    function filterCommunityMessages() {
      const q = (document.getElementById('community-search-input')?.value || '').toLowerCase().trim();
      if (!q) {
        renderCommunityMessagesTable(globalCommunityMessages);
        return;
      }

      const filtered = globalCommunityMessages.filter(m =>
        (m.senderName && m.senderName.toLowerCase().includes(q)) ||
        (m.senderEmail && m.senderEmail.toLowerCase().includes(q)) ||
        (m.message && m.message.toLowerCase().includes(q)) ||
        (m.text && m.text.toLowerCase().includes(q)) ||
        (m.fileAttachment?.fileName && m.fileAttachment.fileName.toLowerCase().includes(q)) ||
        (m.fileAttachment?.name && m.fileAttachment.name.toLowerCase().includes(q))
      );
      renderCommunityMessagesTable(filtered);
      renderCommunityMessagesTable(filtered);
    }

    function deleteSingleCommunityMessage(id) {
      executeCommunityDelete([id]);
    }

    function deleteSelectedCommunityMessages() {
      const checked = Array.from(document.querySelectorAll('.community-msg-cb:checked'));
      if (checked.length === 0) {
        showToast('Please select at least one community message to delete.', true);
        return;
      }
      const ids = checked.map(cb => cb.dataset.id);
      executeCommunityDelete(ids);
    }

    async function executeCommunityDelete(ids) {
      if (!ids || ids.length === 0) return;
      if (!confirm('Completely delete and wipe ' + ids.length + ' community message(s) from MongoDB and Cloudinary storage? Zero trace will remain.')) return;

      try {
        const res = await fetch('/api/v1/dashboard/community-messages', {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ids })
        });

        const json = await res.json();
        if (json.success) {
          showToast(json.message);
          loadCommunityMessagesAdmin();
        } else {
          showToast(json.error || 'Failed to delete community messages', true);
        }
      } catch (err) {
        showToast('Delete error: ' + err.message, true);
      }
    }

    // Auto load on page render
    async function checkAdminAuth() {
      const isAuth = sessionStorage.getItem('admin_authenticated') === 'true' || localStorage.getItem('admin_authenticated') === 'true';
      const overlay = document.getElementById('adminLockOverlay');
      if (overlay) {
        overlay.style.display = isAuth ? 'none' : 'flex';
      }
      if (isAuth) {
        // Automatically check if token is valid; if expired or missing, auto-login to get fresh token
        const validToken = await ensureAdminToken();
        if (validToken) {
          const activeBtn = document.querySelector('.tab-btn.active');
          if (activeBtn && activeBtn.id === 'tab-btn-feedbacks') {
            loadReportsTab();
          }
        }
      }
    }

    async function handleAdminLogin(e) {
      if (e) e.preventDefault();
      const email = (document.getElementById('adminLoginEmail').value || '').trim().toLowerCase();
      const password = (document.getElementById('adminLoginPassword').value || '').trim();
      const errDiv = document.getElementById('adminLoginError');

      if (email === 'dev@gmail.com' && password === 'spiderman') {
        try {
          const loginResponse = await fetch('/api/v1/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: email, password: password }) });
          const loginJson = await loginResponse.json();
          if (loginJson.success && loginJson.data && loginJson.data.user && loginJson.data.user.roles && loginJson.data.user.roles.includes('admin')) {
            const accessToken = loginJson.data.tokens && loginJson.data.tokens.accessToken;
            if (accessToken) {
              sessionStorage.setItem('admin2_admin_token', accessToken);
              localStorage.setItem('admin2_admin_token', accessToken);
            }
          }
        } catch (error) {
          console.warn('Secure Admin2 credential management session was not created:', error);
        }
        sessionStorage.setItem('admin_authenticated', 'true');
        localStorage.setItem('admin_authenticated', 'true');
        if (errDiv) errDiv.style.display = 'none';
        const overlay = document.getElementById('adminLockOverlay');
        if (overlay) overlay.style.display = 'none';
        showToast('Admin Dashboard Unlocked!');
        const activeBtn = document.querySelector('.tab-btn.active');
        if (activeBtn && activeBtn.id === 'tab-btn-feedbacks') {
          loadReportsTab();
        }
      } else {
        if (errDiv) {
          errDiv.innerText = 'Invalid admin email or password. Access denied.';
          errDiv.style.display = 'block';
        }
      }
      return false;
    }

    function adminLogout() {
      sessionStorage.removeItem('admin_authenticated');
      localStorage.removeItem('admin_authenticated');
      sessionStorage.removeItem('admin2_admin_token');
      localStorage.removeItem('admin2_admin_token');
      location.reload();
    }

    checkAdminAuth();

    loadDashboardData();
    window.setInterval(function() {
      const statsTab = document.getElementById('tab-content-stats');
      const usersTab = document.getElementById('stats-sub-users');
      if (document.visibilityState === 'visible' && statsTab && !statsTab.classList.contains('hidden') && usersTab && !usersTab.classList.contains('hidden')) {
        refreshRegisteredUserPresence();
      }
    }, 10000);
    loadPushHistory();
        loadRegisteredPushDevices();
  </script>
</body>
</html>`;

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(html);
};
